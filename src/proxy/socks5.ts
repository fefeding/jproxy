/**
 * SOCKS5 服务端（TCP CONNECT）。支持无认证与用户名/密码认证，
 * 用于让不支持 HTTP 代理的应用（游戏、数据库客户端等）走 jproxy。
 * @module proxy/socks5
 */

import net from 'node:net';
import type { Socket } from 'node:net';
import type { ProxyHandle, Socks5Options } from '../types';

/** 每个 socket 握手阶段尚未消费的字节（避免 unshift 在 data 事件里不重发的坑） */
const pending = new WeakMap<Socket, Buffer>();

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

function endpointToBuffer(host: string, port: number): Buffer {
  const head = Buffer.from([0x05, 0x00, 0x00]);
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) {
    return Buffer.concat([head, Buffer.from([0x01]), Buffer.from(host.split('.').map(Number)), portBuffer(port)]);
  }
  const domain = Buffer.from(host, 'utf8');
  return Buffer.concat([head, Buffer.from([0x03, domain.length]), domain, portBuffer(port)]);
}

function portBuffer(port: number): Buffer {
  const buf = Buffer.alloc(2);
  buf.writeUInt16BE(port, 0);
  return buf;
}

export class Socks5Server implements ProxyHandle {
  private readonly options: Socks5Options;
  private readonly server: net.Server;
  private readonly sockets = new Set<Socket>();
  private port = 0;

  constructor(options: Socks5Options) {
    this.options = options;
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
    try {
      const greeting = await readExact(socket, 2);
      if (greeting[0] !== 0x05) {
        socket.end();
        return;
      }
      const methods = await readExact(socket, greeting[1]);
      const wantsAuth = this.options.auth && methods.includes(0x02);
      const method = wantsAuth ? 0x02 : methods.includes(0x00) ? 0x00 : 0xff;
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
        const credentials = await readExact(socket, authHeader[1]);
        const userLength = credentials[0];
        const username = credentials.subarray(1, 1 + userLength).toString('utf8');
        const passLength = credentials[1 + userLength] || 0;
        const password = credentials.subarray(2 + userLength, 2 + userLength + passLength).toString('utf8');
        if (username !== this.options.auth!.username || password !== this.options.auth!.password) {
          socket.write(Buffer.from([0x01, 0x01]));
          socket.end();
          return;
        }
        socket.write(Buffer.from([0x01, 0x00]));
      }

      const requestHead = await readExact(socket, 4);
      if (requestHead[1] !== 0x01) {
        socket.write(Buffer.concat([endpointToBuffer('0.0.0.0', 0).subarray(0, 3), Buffer.from([0x01]), Buffer.alloc(6)]));
        socket.end();
        return;
      }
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
      const portBuf = await readExact(socket, 2);
      const port = portBuf.readUInt16BE(0);

      const upstream = net.connect(port, host);
      const onError = () => {
        socket.write(Buffer.concat([Buffer.from([0x05, 0x05, 0x00, 0x01]), Buffer.alloc(4), portBuffer(0)]));
        socket.end();
      };
      upstream.once('error', onError);
      upstream.once('connect', () => {
        upstream.off('error', onError);
        socket.write(endpointToBuffer('0.0.0.0', 0));
        upstream.pipe(socket);
        socket.pipe(upstream);
      });
      this.options.onLog?.(`SOCKS5 ${host}:${port}`);
    } catch {
      if (!socket.destroyed) socket.end();
    }
  }

  async close(): Promise<void> {
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }
}

export async function startSocks5(options: Socks5Options): Promise<Socks5Server> {
  return new Socks5Server(options).listen();
}
