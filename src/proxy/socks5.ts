/**
 * SOCKS5 服务端（TCP CONNECT + UDP ASSOCIATE）。支持无认证与用户名/密码认证，
 * 用于让不支持 HTTP 代理的应用（游戏、数据库客户端等）走 jproxy。
 * UDP 中继仅接受来自对应 TCP 控制连接的客户端地址的数据报，并按规则引擎抓包。
 * @module proxy/socks5
 */

import net from 'node:net';
import dgram from 'node:dgram';
import type { AddressInfo, Socket } from 'node:net';
import type { RemoteInfo } from 'node:dgram';
import type { ProxyHandle, RequestContext, Socks5Options } from '../types';
import { RuleEngine } from '../rules/engine';
import { applyPlugins } from '../plugin/index';
import { createRequestContext, finishContext } from './context';

/** 握手阶段最长等待时间；超时后销毁 socket，避免半开连接长期占用资源 */
const DEFAULT_HANDSHAKE_TIMEOUT = 30_000;

/** SOCKS5 命令字 */
const CMD_CONNECT = 0x01;
const CMD_UDP_ASSOCIATE = 0x03;

/** 每个 socket 握手阶段尚未消费的字节（避免 unshift 在 data 事件里不重发的坑） */
const pending = new WeakMap<Socket, Buffer>();

/** SOCKS5 扩展参数：在公共 Socks5Options 之上增加规则/抓包/超时能力 */
export interface Socks5AdvancedOptions extends Socks5Options {
  /** 规则文件内容 */
  rules?: string;
  /** 值表（```name ... ```） */
  values?: Record<string, string>;
  /** 抓包回调 */
  onCapture?: (ctx: RequestContext) => void;
  /** 握手超时（毫秒）；默认 30s */
  handshakeTimeout?: number;
  /** CONNECT 建立 TCP 连接的超时（毫秒）；默认 10s，0 表示不限制 */
  connectTimeout?: number;
}

/** SOCKS5 CONNECT 的默认建连超时 */
const DEFAULT_CONNECT_TIMEOUT = 10_000;

function readExact(socket: Socket, size: number): Promise<Buffer> {
  let buffer = pending.get(socket) ?? Buffer.alloc(0);
  if (buffer.length >= size) {
    pending.set(socket, buffer.subarray(size));
    return Promise.resolve(buffer.subarray(0, size));
  }
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      socket.off('data', onData);
      socket.off('error', onError);
      socket.off('close', onClose);
    };
    const onData = (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length < size) return;
      cleanup();
      pending.set(socket, buffer.subarray(size));
      resolve(buffer.subarray(0, size));
    };
    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };
    const onClose = () => {
      cleanup();
      reject(new Error('socket closed during SOCKS5 handshake'));
    };
    socket.on('data', onData);
    socket.once('error', onError);
    socket.once('close', onClose);
  });
}

/** 把 IPv6 文本展开为 8 个 16 位分组，兼容 :: 压缩写法与 ::ffff:1.2.3.4 嵌入写法 */
function expandIPv6(host: string): number[] {
  const address = host.split('%')[0].toLowerCase();
  const groups = (part: string): number[] =>
    part
      ? part.split(':').flatMap((segment) => {
          if (segment.includes('.')) {
            const octets = segment.split('.').map(Number);
            return [(octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]];
          }
          return [parseInt(segment, 16) || 0];
        })
      : [];
  const halves = address.split('::');
  if (halves.length === 1) return groups(halves[0]);
  const left = groups(halves[0]);
  const right = groups(halves[1]);
  return [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill(0), ...right];
}

function portBuffer(port: number): Buffer {
  const buf = Buffer.alloc(2);
  buf.writeUInt16BE(port, 0);
  return buf;
}

/** 把地址规范化：IPv4-mapped IPv6（::ffff:a.b.c.d）视为普通 IPv4 */
function normalizeAddress(address: string | undefined): string {
  if (!address) return '';
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(address);
  if (mapped) return mapped[1];
  return address.replace(/^::ffff:/i, '').toLowerCase();
}

/** 编码 SOCKS5 地址字段（不含 05 00 00 回复头）：IPv4 / IPv6 / 域名 -> ATYP 0x01 / 0x04 / 0x03 */
function encodeAddressField(host: string): Buffer {
  if (net.isIP(host) === 4) {
    return Buffer.concat([Buffer.from([0x01]), Buffer.from(host.split('.').map(Number))]);
  }
  if (net.isIP(host) === 6) {
    const address = Buffer.alloc(16);
    expandIPv6(host).forEach((group, index) => address.writeUInt16BE(group, index * 2));
    return Buffer.concat([Buffer.from([0x04]), address]);
  }
  const domain = Buffer.from(host, 'utf8');
  return Buffer.concat([Buffer.from([0x03, domain.length]), domain]);
}

/** 编码 SOCKS5 回复：VER=5 REP=0 RSV=0 + 地址字段 + 端口 */
export function encodeSocks5Endpoint(host: string, port: number): Buffer {
  return Buffer.concat([Buffer.from([0x05, 0x00, 0x00]), encodeAddressField(host), portBuffer(port)]);
}

/** UDP 数据报头：RSV(2) FRAG(1) ATYP(1) DST.ADDR(var) DST.PORT(2) DATA，FRAG 必须为 0 */
function parseUdpHeader(packet: Buffer): { host: string; port: number; data: Buffer; atyp: number } | null {
  if (packet.length < 5) return null;
  if (packet[0] !== 0x00 || packet[1] !== 0x00 || packet[2] !== 0x00) return null; // RSV + FRAG
  const atyp = packet[3];
  let offset = 4;
  let host: string;
  if (atyp === 0x01) {
    if (packet.length < 8) return null;
    host = Array.from(packet.subarray(4, 8)).join('.');
    offset = 8;
  } else if (atyp === 0x03) {
    const length = packet[4];
    if (packet.length < 5 + length + 2) return null;
    host = packet.subarray(5, 5 + length).toString('utf8');
    offset = 5 + length;
  } else if (atyp === 0x04) {
    if (packet.length < 20) return null;
    const ip = packet.subarray(4, 20);
    const groups: string[] = [];
    for (let i = 0; i < 16; i += 2) groups.push(ip.readUInt16BE(i).toString(16));
    host = groups.join(':');
    offset = 20;
  } else {
    return null;
  }
  if (packet.length < offset + 2) return null;
  const port = packet.readUInt16BE(offset);
  return { host, port, data: packet.subarray(offset + 2), atyp };
}

/** 把上游回包封装为 SOCKS5 UDP 帧：RSV=0 FRAG=0 ATYP + 源地址 + 源端口 + DATA */
function encodeUdpFrame(host: string, port: number, data: Buffer): Buffer {
  return Buffer.concat([Buffer.from([0x00, 0x00, 0x00]), encodeAddressField(host), portBuffer(port), data]);
}

/** UDP 请求的 URL 形式，供 createRequestContext 解析 host / targetPort */
function udpUrl(host: string, port: number): string {
  const authority = net.isIP(host) === 6 ? `[${host}]` : host;
  return `udp://${authority}:${port}/`;
}

/** 单个 UDP ASSOCIATE 会话：中继 socket、允许的客户端地址/端口、目标 socket 集合 */
interface UdpSession {
  relay: dgram.Socket;
  clientAddress: string;
  /** 客户端 UDP 源端口：ASSOCIATE 声明的端口或首个合法数据报锁定 */
  clientPort: number;
  targets: Map<string, dgram.Socket>;
  closed: boolean;
}

export class Socks5Server implements ProxyHandle {
  readonly engine: RuleEngine;
  private readonly options: Socks5AdvancedOptions;
  private readonly server: net.Server;
  private readonly sockets = new Set<Socket>();
  private readonly udpSockets = new Set<dgram.Socket>();
  private port = 0;

  constructor(options: Socks5AdvancedOptions) {
    this.options = options;
    this.engine = new RuleEngine({ raw: options.rules, values: options.values, onLog: options.onLog });
    applyPlugins(this.engine);
    this.server = net.createServer((socket) => void this.handleConnection(socket));
    this.server.on('connection', (socket) => {
      this.sockets.add(socket);
      socket.on('close', () => this.sockets.delete(socket));
    });
  }

  async listen(): Promise<this> {
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(this.options.port, this.options.host || '127.0.0.1', resolve);
    });
    const address = this.server.address();
    this.port = typeof address === 'object' && address ? address.port : this.options.port;
    return this;
  }

  get listeningPort(): number {
    return this.port;
  }

  private async handleConnection(socket: Socket): Promise<void> {
    socket.on('error', () => undefined);
    const configuredTimeout = this.options.handshakeTimeout;
    const handshakeTimeout = configuredTimeout && configuredTimeout > 0 ? configuredTimeout : DEFAULT_HANDSHAKE_TIMEOUT;
    const timer = setTimeout(() => {
      if (!socket.destroyed) socket.destroy();
    }, handshakeTimeout);
    try {
      const greeting = await readExact(socket, 2);
      if (greeting[0] !== 0x05) {
        socket.end();
        return;
      }
      const methods = await readExact(socket, greeting[1]);
      // 配置认证后只允许 0x02；只提供 0x00 的客户端必须被拒绝，不能降级绕过认证
      const method = this.options.auth
        ? methods.includes(0x02)
          ? 0x02
          : 0xff
        : methods.includes(0x00)
          ? 0x00
          : 0xff;
      socket.write(Buffer.from([0x05, method]));
      if (method === 0xff) {
        socket.end();
        return;
      }

      if (method === 0x02) {
        const authHeader = await readExact(socket, 2);
        if (authHeader[0] !== 0x01) {
          socket.end();
          return;
        }
        const username = (await readExact(socket, authHeader[1])).toString('utf8');
        const passLength = (await readExact(socket, 1))[0];
        const password = (await readExact(socket, passLength)).toString('utf8');
        if (username !== this.options.auth!.username || password !== this.options.auth!.password) {
          this.options.onLog?.('SOCKS5 authentication failed');
          socket.write(Buffer.from([0x01, 0x01]));
          socket.end();
          return;
        }
        socket.write(Buffer.from([0x01, 0x00]));
      }

      const requestHead = await readExact(socket, 4);
      if (requestHead[0] !== 0x05 || requestHead[2] !== 0x00) {
        socket.end();
        return;
      }
      const command = requestHead[1];
      const addressType = requestHead[3];
      let host = '';
      if (addressType === 0x01) {
        host = (await readExact(socket, 4)).join('.');
      } else if (addressType === 0x03) {
        const length = (await readExact(socket, 1))[0];
        host = (await readExact(socket, length)).toString('utf8');
      } else if (addressType === 0x04) {
        // 16 字节按每 2 字节一组转成 8 段十六进制，才是合法 IPv6 文本形式
        const ip = await readExact(socket, 16);
        const groups: string[] = [];
        for (let i = 0; i < 16; i += 2) groups.push(ip.readUInt16BE(i).toString(16));
        host = groups.join(':');
      } else {
        socket.end();
        return;
      }
      const port = (await readExact(socket, 2)).readUInt16BE(0);

      clearTimeout(timer);
      if (command === CMD_CONNECT) {
        await this.handleConnect(socket, host, port);
      } else if (command === CMD_UDP_ASSOCIATE) {
        await this.handleUdpAssociate(socket, host, port, addressType);
      } else {
        socket.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00, 0x01]), Buffer.alloc(4), portBuffer(0)]));
        socket.end();
      }
    } catch {
      if (!socket.destroyed) socket.end();
    } finally {
      clearTimeout(timer);
    }
  }

  /** CONNECT：先跑规则引擎再建立 TCP 隧道，并输出抓包上下文 */
  private async handleConnect(socket: Socket, host: string, port: number): Promise<void> {
    let targetHost = host;
    let targetPort = port;
    const authority = net.isIP(host) === 6 ? `[${host}]` : host;
    const ctx = createRequestContext({
      method: 'CONNECT',
      url: `tcp://${authority}:${port}/`,
      reqHeaders: {},
      isHttps: false,
      remoteIp: socket.remoteAddress,
      clientPort: socket.remotePort
    });
    try {
      await this.engine.applyRequest(ctx);
    } catch (err) {
      ctx.error = (err as Error).message;
      this.options.onLog?.(`SOCKS5 rule error: ${ctx.error}`);
    }
    try {
      if (ctx.shortCircuit) {
        throw new Error('SOCKS5 CONNECT does not support rule short circuit');
      }
      // 规则 target:// 改写的目标必须真正用于建连（此前只写进 ctx.upstreamUrl 后被忽略）
      if (ctx.upstreamUrl) {
        try {
          const rewritten = new URL(ctx.upstreamUrl);
          targetHost = rewritten.hostname.replace(/^\[|\]$/g, '');
          targetPort = Number(rewritten.port) || (rewritten.protocol === 'https:' || rewritten.protocol === 'wss:' ? 443 : 80);
        } catch {
          throw new Error(`invalid SOCKS5 target: ${ctx.upstreamUrl}`);
        }
      }
      const upstream = net.connect(targetPort, targetHost);
      const connectTimeout = this.options.connectTimeout ?? DEFAULT_CONNECT_TIMEOUT;
      await new Promise<void>((resolve, reject) => {
        let timer: NodeJS.Timeout | undefined;
        const cleanup = () => {
          if (timer) clearTimeout(timer);
          upstream.off('error', onError);
          upstream.off('connect', onConnect);
        };
        const onError = (err: Error) => {
          cleanup();
          upstream.destroy();
          reject(err);
        };
        const onConnect = () => {
          cleanup();
          resolve();
        };
        if (connectTimeout > 0 && Number.isFinite(connectTimeout)) {
          timer = setTimeout(() => onError(new Error(`SOCKS5 connect timeout after ${connectTimeout}ms`)), connectTimeout);
        }
        upstream.once('error', onError);
        upstream.once('connect', onConnect);
      });
      if (ctx.targetIp === undefined) ctx.targetIp = upstream.remoteAddress;
      if (ctx.targetPort === undefined) ctx.targetPort = upstream.remotePort;
      socket.write(encodeSocks5Endpoint('0.0.0.0', 0));
      upstream.on('error', () => socket.destroy());
      socket.on('close', () => upstream.destroy());
      upstream.on('close', () => socket.destroy());
      upstream.pipe(socket);
      socket.pipe(upstream);
      this.options.onLog?.(`SOCKS5 ${targetHost}:${targetPort}`);
    } catch (err) {
      ctx.error = (err as Error).message;
      this.options.onLog?.(`SOCKS5 connect ${targetHost}:${targetPort} failed: ${ctx.error}`);
      if (!socket.destroyed) {
        socket.write(Buffer.concat([Buffer.from([0x05, 0x05, 0x00, 0x01]), Buffer.alloc(4), portBuffer(0)]));
        socket.end();
      }
    } finally {
      finishContext(ctx);
      this.options.onCapture?.(ctx);
    }
  }

  /** UDP ASSOCIATE：绑定 UDP 中继，仅接受控制连接对端的数据报，转发并回封 SOCKS UDP 帧 */
  private async handleUdpAssociate(socket: Socket, _host: string, _port: number, addressType: number): Promise<void> {
    const configuredHost = this.options.host || '127.0.0.1';
    const bindHost = normalizeAddress(configuredHost) === '0.0.0.0' || normalizeAddress(configuredHost) === '::'
      ? normalizeAddress(socket.localAddress) || '127.0.0.1'
      : normalizeAddress(configuredHost) || '127.0.0.1';
    const family = net.isIP(bindHost) === 6 ? 'udp6' : 'udp4';
    const clientAddress = normalizeAddress(socket.remoteAddress);
    const declaredPort = _port || 0;

    const relay = dgram.createSocket(family);
    const session: UdpSession = { relay, clientAddress, clientPort: declaredPort, targets: new Map(), closed: false };
    this.trackUdpSocket(relay);
    relay.on('error', (err) => this.options.onLog?.(`SOCKS5 UDP relay error: ${err.message}`));
    relay.on('message', (packet: Buffer, rinfo: RemoteInfo) => {
      void this.handleUdpPacket(session, packet, rinfo).catch((err: Error) => {
        this.options.onLog?.(`SOCKS5 UDP packet error: ${err.message}`);
      });
    });
    socket.once('close', () => this.closeUdpSession(session));

    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        relay.off('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        relay.off('error', onError);
        resolve();
      };
      relay.once('error', onError);
      relay.once('listening', onListening);
      relay.bind(0, bindHost);
    });

    // 尽量沿用客户端请求的地址类型回复 BND.ADDR / BND.PORT
    let replyHost = bindHost;
    let replyAtyp = addressType;
    if (addressType === 0x04 && family !== 'udp6') {
      replyAtyp = 0x01;
    } else if (addressType !== 0x04 && family === 'udp6') {
      replyAtyp = 0x04;
    }
    if (replyAtyp === 0x01 && net.isIP(replyHost) !== 4) replyHost = '0.0.0.0';
    if (replyAtyp === 0x04 && net.isIP(replyHost) !== 6) replyHost = '::';
    const replyAddress = encodeAddressField(replyHost);
    socket.write(Buffer.concat([Buffer.from([0x05, 0x00, 0x00]), replyAddress, portBuffer((relay.address() as AddressInfo).port)]));
    this.options.onLog?.(`SOCKS5 UDP ASSOCIATE ${clientAddress} -> ${bindHost}${declaredPort ? `:${declaredPort}` : ''}`);
  }

  /** 单个 UDP 数据报：校验来源、解析 SOCKS UDP 头、跑规则、转发并抓包 */
  private async handleUdpPacket(session: UdpSession, packet: Buffer, rinfo: RemoteInfo): Promise<void> {
    if (session.closed) return;
    const source = normalizeAddress(rinfo.address);
    if (source !== session.clientAddress) {
      this.options.onLog?.(`SOCKS5 UDP dropped packet from unexpected peer ${source}:${rinfo.port}`);
      return;
    }
    // 锁定客户端 UDP 端口：优先使用 ASSOCIATE 声明的端口，否则以首个合法数据报为准
    if (session.clientPort === 0) {
      session.clientPort = rinfo.port;
    } else if (rinfo.port !== session.clientPort) {
      this.options.onLog?.(`SOCKS5 UDP dropped packet from unexpected port ${source}:${rinfo.port}`);
      return;
    }
    const header = parseUdpHeader(packet);
    if (!header) {
      this.options.onLog?.('SOCKS5 UDP dropped malformed or fragmented packet');
      return;
    }
    const ctx = createRequestContext({
      method: 'UDP',
      url: udpUrl(header.host, header.port),
      reqHeaders: {},
      isHttps: false,
      remoteIp: source,
      clientPort: rinfo.port
    });
    ctx.reqBody = header.data;
    try {
      await this.engine.applyRequest(ctx);
      if (ctx.shortCircuit) throw new Error('SOCKS5 UDP does not support rule short circuit');
      const payload = ctx.reqBody && ctx.reqBody.length ? ctx.reqBody : header.data;
      this.forwardUdp(session, header.host, header.port, payload, ctx);
    } catch (err) {
      ctx.error = (err as Error).message;
      this.options.onLog?.(`SOCKS5 UDP rule error: ${ctx.error}`);
    } finally {
      finishContext(ctx);
      this.options.onCapture?.(ctx);
    }
  }

  /** 为每个目标地址维护独立 UDP socket（按地址族），回包经中继封帧后发回客户端 */
  private forwardUdp(session: UdpSession, host: string, port: number, data: Buffer, ctx: RequestContext): void {
    if (session.closed) return;
    const key = `${net.isIP(host) === 6 ? '6' : '4'}:${host}:${port}`;
    let target = session.targets.get(key);
    if (!target) {
      const family = net.isIP(host) === 6 ? 'udp6' : 'udp4';
      target = dgram.createSocket(family);
      this.trackUdpSocket(target);
      target.on('error', (err) => {
        ctx.error = `SOCKS5 UDP target ${host}:${port} error: ${err.message}`;
        this.options.onLog?.(ctx.error);
        session.targets.delete(key);
        try { target!.close(); } catch { /* 已关闭 */ }
      });
      target.on('message', (reply: Buffer, rinfo: RemoteInfo) => {
        if (session.closed) return;
        try {
          const frame = encodeUdpFrame(normalizeAddress(rinfo.address) || rinfo.address, rinfo.port, reply);
          session.relay.send(frame, session.clientPort, session.clientAddress);
        } catch (err) {
          this.options.onLog?.(`SOCKS5 UDP reply failed: ${(err as Error).message}`);
        }
      });
      session.targets.set(key, target);
    }
    try {
      target.send(data, port, host);
    } catch (err) {
      ctx.error = `SOCKS5 UDP send ${host}:${port} failed: ${(err as Error).message}`;
      this.options.onLog?.(ctx.error);
    }
  }

  private trackUdpSocket(socket: dgram.Socket): void {
    this.udpSockets.add(socket);
    socket.once('close', () => this.udpSockets.delete(socket));
  }

  private closeUdpSession(session: UdpSession): void {
    if (session.closed) return;
    session.closed = true;
    for (const target of session.targets.values()) {
      try { target.close(); } catch { /* 已关闭 */ }
    }
    session.targets.clear();
    try { session.relay.close(); } catch { /* 已关闭 */ }
  }

  async close(): Promise<void> {
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
    for (const socket of this.udpSockets) {
      try { socket.close(); } catch { /* 已关闭 */ }
    }
    this.udpSockets.clear();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }
}

export async function startSocks5(options: Socks5AdvancedOptions): Promise<Socks5Server> {
  return new Socks5Server(options).listen();
}
