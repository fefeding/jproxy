/**
 * 正向代理：普通 HTTP 请求、HTTPS CONNECT（可选 MITM）、WebSocket 升级与 TCP 隧道。
 * 与规则引擎通过 RequestContext 交互，任何操作符都无需了解 socket 细节。
 * @module proxy/forward
 */

import http from 'node:http';
import http2 from 'node:http2';
import net from 'node:net';
import tls from 'node:tls';
import type { Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Http2ServerRequest, Http2ServerResponse } from 'node:http2';
import type { ForwardProxyOptions, ProxyHandle, RequestContext } from '../types';
import { RuleEngine } from '../rules/engine';
import { applyPlugins } from '../plugin/index';
import { CertificateManager, defaultCADir } from '../cert/ca';
import { createRequestContext, finishContext } from './context';
import { acquireHttp2Pool, connectUpstream, requestUpstream, writeClientResponse } from './upstream';
import { WebSocketFrameTap, readWebSocketUpgrade } from './ws-frame';

/** 传输层超时配置；ForwardProxyOptions 未声明这些字段，按可选扩展读取，不影响现有调用方 */
export interface ForwardTimeoutOptions {
  /** TCP 连接建立超时（毫秒） */
  connectTimeout?: number;
  /** 握手 / 响应空闲超时（毫秒） */
  responseTimeout?: number;
}

function transportOptions(options: object): ForwardTimeoutOptions {
  const extended = options as ForwardTimeoutOptions;
  return { connectTimeout: extended.connectTimeout, responseTimeout: extended.responseTimeout };
}

/** 解析 CONNECT 目标：兼容 example.com:443、[::1]:443 与裸 IPv6（::1） */
export function splitHostPort(target: string): { host: string; port: number } {
  const text = target.trim();
  const bracket = /^\[([^\]]+)\](?::(\d+))?$/.exec(text);
  if (bracket) return { host: bracket[1], port: bracket[2] ? Number(bracket[2]) : 443 };
  // 裸 IPv6 里末尾的 :1 是地址的一部分，不能误当成端口
  if (net.isIP(text)) return { host: text, port: 443 };
  const match = /^(.+):(\d+)$/.exec(text);
  if (!match) return { host: text, port: 443 };
  return { host: match[1], port: Number(match[2]) };
}

function authorityFor(host: string, port: number): string {
  return `${net.isIP(host) === 6 ? `[${host}]` : host}:${port}`;
}

function tunnel(a: Duplex, b: Duplex, tap?: WebSocketFrameTap): void {
  const pipe = (from: Duplex, to: Duplex, direction?: 'in' | 'out') => {
    from.on('data', (chunk: Buffer) => {
      const bytes = tap && direction ? tap.consume(direction, Buffer.from(chunk)) : chunk;
      if (bytes.length && !to.destroyed) to.write(bytes);
    });
    from.on('error', () => to.destroy());
    from.on('close', () => to.destroy());
  };
  // a = 上游 socket，b = 客户端 socket
  pipe(a, b, 'out');
  pipe(b, a, 'in');
}

/** HTTP/2 不允许逐跳头部；统一写 content-length，复用 HTTP/1 的语义 */
function writeH2ClientResponse(
  res: Http2ServerResponse,
  statusCode: number,
  headers: Record<string, string>,
  body: Buffer,
  method = 'GET'
): void {
  const safe: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    const lower = key.toLowerCase();
    if (lower.startsWith(':') || ['connection', 'transfer-encoding', 'keep-alive', 'upgrade', 'proxy-connection', 'http2-settings'].includes(lower)) continue;
    safe[lower] = value;
  }
  if (statusCode === 204 || statusCode === 304) delete safe['content-length'];
  else safe['content-length'] = String(body.length);
  res.writeHead(statusCode, safe);
  res.end(method === 'HEAD' || statusCode === 204 || statusCode === 304 ? Buffer.alloc(0) : body);
}

export class ForwardProxy implements ProxyHandle {
  readonly engine: RuleEngine;
  private readonly options: ForwardProxyOptions;
  private readonly httpServer: http.Server;
  private readonly mitmServer: http.Server;
  /** 可选独立 h2c 监听器；主 listener 继续只解析 HTTP/1.1 */
  private h2cServer?: http2.Http2Server;
  /** MITM TLS 上 ALPN 协商到 h2 的连接交给该 server 处理 */
  private mitmH2Server?: http2.Http2Server;
  private tlsServer?: tls.Server;
  private certManager?: CertificateManager;
  private mitmEnabled: boolean;
  private initialized = false;
  private port = 0;
  private h2Port = 0;
  private readonly sockets = new Set<Duplex>();
  private readonly releaseHttp2Pool: () => void;

  constructor(options: ForwardProxyOptions) {
    this.options = options;
    this.mitmEnabled = options.mitm !== false;
    this.releaseHttp2Pool = acquireHttp2Pool();
    this.engine = new RuleEngine({ raw: options.rules, values: options.values, onLog: options.onLog });
    applyPlugins(this.engine);

    this.httpServer = http.createServer((req, res) => void this.handleHttp(req, res, false));
    this.httpServer.on('connect', (req, socket, head) => void this.handleConnect(req, socket as Socket, head));
    this.httpServer.on('upgrade', (req, socket, head) => void this.handleUpgrade(req, socket as Socket, head, false));

    // TLS 解密后的流量由这个普通 http.Server 解析，复用同一套 handleHttp
    this.mitmServer = http.createServer((req, res) => void this.handleHttp(req, res, true));
    this.mitmServer.on('upgrade', (req, socket, head) => void this.handleUpgrade(req, socket as Socket, head, true));

    const h2Port = options.h2Port;
    if (typeof h2Port === 'number' && Number.isInteger(h2Port) && h2Port >= 0 && h2Port <= 65535) {
      // 独立 h2c 监听器：避免把主 HTTP/1 listener 改成 http2 server 而影响 CONNECT / upgrade
      this.h2cServer = http2.createServer(
        // Node 运行时支持明文 server 的 HTTP/1 回退；@types/node 20 仅在 SecureServerOptions 上声明该字段
        { allowHTTP1: true } as http2.SecureServerOptions,
        (req: Http2ServerRequest | IncomingMessage, res: Http2ServerResponse | ServerResponse) => {
          if (req instanceof http2.Http2ServerRequest && res instanceof http2.Http2ServerResponse) {
            void this.handleH2Request(req, res, false);
          } else {
            void this.handleHttp(req as IncomingMessage, res as ServerResponse, false);
          }
        }
      );
      this.h2cServer.on('sessionError', (err) => this.options.onLog?.(`h2c session error: ${err.message}`));
      this.trackServer(this.h2cServer);
    }

    for (const server of [this.httpServer, this.mitmServer]) {
      server.on('connection', (socket) => {
        this.sockets.add(socket);
        socket.on('close', () => this.sockets.delete(socket));
      });
      server.on('clientError', (_err, socket) => {
        if (!socket.destroyed) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
      });
    }
  }

  /** 记录 server 上的 socket，close() 时统一销毁，避免长连接阻塞关闭 */
  private trackServer(server: http.Server | http2.Http2Server): void {
    server.on('connection', (socket) => {
      this.sockets.add(socket);
      socket.on('close', () => this.sockets.delete(socket));
    });
  }

  /** 按需初始化 CA / TLS 资源；供 init() 与运行时开启 MITM 共用，失败时允许重试。 */
  private async initMitm(): Promise<void> {
    if (this.tlsServer) return;
    this.certManager = await CertificateManager.create(this.options.caDir || defaultCADir());
    const defaultCert = this.certManager.sign('localhost');
    this.mitmH2Server = http2.createServer((req, res) => void this.handleH2Request(req, res, true));
    this.mitmH2Server.on('sessionError', (err) => this.options.onLog?.(`MITM h2 session error: ${err.message}`));
    this.tlsServer = tls.createServer(
      {
        key: defaultCert.key,
        cert: defaultCert.cert,
        ALPNProtocols: ['h2', 'http/1.1'],
        SNICallback: (servername, callback) => {
          try {
            callback(null, this.certManager!.sign(servername || 'localhost').secureContext);
          } catch (err) {
            callback(err as Error);
          }
        }
      },
      (socket) => {
        this.sockets.add(socket);
        socket.on('close', () => this.sockets.delete(socket));
        socket.on('error', () => undefined);
        // ALPN h2 交给 http2 server；http/1.1 与 WebSocket 升级仍走原 MITM 解析器
        if ((socket as tls.TLSSocket).alpnProtocol === 'h2') {
          this.mitmH2Server!.emit('connection', socket);
        } else {
          this.mitmServer.emit('connection', socket);
        }
      }
    );
    this.tlsServer.on('tlsClientError', () => undefined);
  }

  /** 初始化基础资源；共享 listener 模式下只调用此方法，不创建额外监听。 */
  async init(): Promise<this> {
    if (this.initialized) return this;
    if (this.mitmEnabled) await this.initMitm();
    this.initialized = true;
    return this;
  }

  /** 当前是否对 CONNECT 进行 TLS 解密 */
  get isMitmEnabled(): boolean {
    return this.mitmEnabled;
  }

  /** 运行时切换 HTTPS MITM；开启时按需初始化 CA / TLS 资源，失败不改变状态 */
  async setMitm(enabled: boolean): Promise<void> {
    if (enabled) await this.initMitm();
    this.mitmEnabled = enabled;
  }

  async listen(): Promise<this> {
    await this.init();
    await new Promise<void>((resolve, reject) => {
      this.httpServer.once('error', reject);
      this.httpServer.listen(this.options.port, this.options.host || '127.0.0.1', resolve);
    });
    const address = this.httpServer.address();
    this.port = typeof address === 'object' && address ? address.port : this.options.port;
    await this.listenH2c();
    return this;
  }

  /**
   * 启动可选的独立 h2c 监听器。共享 listener 模式（attach / CLI）不会走 listen()，
   * 需由宿主显式调用，否则 --h2-port 只被解析却从未监听。
   */
  async listenH2c(host = this.options.host || '127.0.0.1'): Promise<number> {
    if (!this.h2cServer) return 0;
    if (!this.h2cServer.listening) {
      await new Promise<void>((resolve, reject) => {
        this.h2cServer!.once('error', reject);
        this.h2cServer!.listen(this.options.h2Port ?? 0, host, resolve);
      });
    }
    const h2Address = this.h2cServer.address();
    this.h2Port = typeof h2Address === 'object' && h2Address ? h2Address.port : (this.options.h2Port ?? 0);
    return this.h2Port;
  }

  /** 独立 h2c 监听器的实际端口；未配置 h2Port 时为 0 */
  get h2ListeningPort(): number {
    return this.h2Port;
  }

  /** 共享 listener 模式下回填实际监听端口，供 status 使用。 */
  setListeningPort(port: number): void {
    this.port = port;
  }

  /** 共享 listener 的请求入口。 */
  handleRequest(req: IncomingMessage, res: ServerResponse, isHttps = false): Promise<void> {
    return this.handleHttp(req, res, isHttps);
  }

  /** 共享 listener 的 CONNECT 入口。 */
  handleConnectRequest(req: IncomingMessage, socket: Socket, head: Buffer): Promise<void> {
    return this.handleConnect(req, socket, head);
  }

  /** 共享 listener 的 WebSocket upgrade 入口。 */
  handleUpgradeRequest(req: IncomingMessage, socket: Socket, head: Buffer, isHttps = false): Promise<void> {
    return this.handleUpgrade(req, socket, head, isHttps);
  }

  /**
   * 把代理协议处理绑定到外部 http.Server（共享监听模式）。
   * request 事件先交给 shouldManage 判断，命中则调用 onManage，否则进入代理；connect / upgrade 始终走代理。
   * 返回外部 server 上需要销毁的 socket 集合，供关闭时使用。
   */
  attach(
    server: http.Server,
    onManage: (req: IncomingMessage, res: ServerResponse) => void,
    shouldManage: (req: IncomingMessage) => boolean
  ): Set<Socket> {
    const sockets = new Set<Socket>();
    server.on('request', (req, res) => {
      if (shouldManage(req)) return onManage(req, res);
      void this.handleRequest(req, res, false);
    });
    server.on('connect', (req, socket, head) => {
      void this.handleConnectRequest(req, socket as Socket, head);
    });
    server.on('upgrade', (req, socket, head) => {
      void this.handleUpgradeRequest(req, socket as Socket, head, false);
    });
    server.on('connection', (socket) => {
      const client = socket as Socket;
      sockets.add(client);
      client.on('close', () => sockets.delete(client));
    });
    server.on('clientError', (_err, socket) => {
      if (!socket.destroyed) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
    });
    return sockets;
  }

  get listeningPort(): number {
    return this.port;
  }

  private buildUrl(req: IncomingMessage, isHttps: boolean): string {
    const raw = req.url || '/';
    if (/^https?:\/\//i.test(raw)) return raw;
    const host = req.headers.host || 'localhost';
    return `${isHttps ? 'https' : 'http'}://${host}${raw}`;
  }

  private async handleHttp(req: IncomingMessage, res: ServerResponse, isHttps: boolean): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const ctx = createRequestContext({
      method: req.method || 'GET',
      url: this.buildUrl(req, isHttps),
      httpVersion: req.httpVersion,
      reqHeaders: req.headers,
      isHttps,
      remoteIp: req.socket.remoteAddress,
      clientPort: req.socket.remotePort
    });
    ctx.reqBody = Buffer.concat(chunks);

    try {
      await this.engine.applyRequest(ctx);
      if (ctx.shortCircuit) {
        ctx.statusCode = ctx.shortCircuit.statusCode;
        ctx.resHeaders = ctx.shortCircuit.headers;
        ctx.resBody = ctx.shortCircuit.body;
      } else {
        const response = await requestUpstream(
          ctx,
          ctx.upstreamProxy || this.options.upstreamProxy,
          transportOptions(this.options)
        );
        ctx.statusCode = response.statusCode;
        ctx.resHeaders = response.headers;
        ctx.resBody = response.body;
        await this.engine.applyResponse(ctx);
      }

      writeClientResponse(
        res,
        ctx.statusCode,
        ctx.resHeaders,
        ctx.resBody || Buffer.alloc(0),
        ctx.method
      );
    } catch (err) {
      ctx.error = (err as Error).message;
      this.options.onLog?.(`jproxy upstream error: ${ctx.error}`);
      ctx.statusCode = 502;
      ctx.resHeaders = { 'content-type': 'text/plain; charset=utf-8' };
      ctx.resBody = Buffer.from(`jproxy upstream error: ${ctx.error}`);
      writeClientResponse(res, 502, ctx.resHeaders, ctx.resBody, ctx.method);
    } finally {
      finishContext(ctx);
      this.options.onCapture?.(ctx);
    }
  }

  /** h2c 显式监听与 MITM ALPN=h2 共用：与 HTTP/1 完全相同的规则/抓包流水线 */
  private async handleH2Request(req: Http2ServerRequest, res: Http2ServerResponse, isHttps: boolean): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const rawHeaders: Record<string, string | string[] | undefined> = {};
    for (const [key, value] of Object.entries(req.headers)) {
      if (!key.startsWith(':')) rawHeaders[key] = value;
    }
    const ctx = createRequestContext({
      method: req.method || 'GET',
      url: this.buildH2Url(req, isHttps),
      httpVersion: '2.0',
      reqHeaders: rawHeaders,
      isHttps,
      remoteIp: req.socket.remoteAddress,
      clientPort: req.socket.remotePort
    });
    ctx.reqBody = Buffer.concat(chunks);

    try {
      await this.engine.applyRequest(ctx);
      if (ctx.shortCircuit) {
        ctx.statusCode = ctx.shortCircuit.statusCode;
        ctx.resHeaders = ctx.shortCircuit.headers;
        ctx.resBody = ctx.shortCircuit.body;
      } else {
        const response = await requestUpstream(
          ctx,
          ctx.upstreamProxy || this.options.upstreamProxy,
          transportOptions(this.options)
        );
        ctx.statusCode = response.statusCode;
        ctx.resHeaders = response.headers;
        ctx.resBody = response.body;
        await this.engine.applyResponse(ctx);
      }
      writeH2ClientResponse(res, ctx.statusCode, ctx.resHeaders, ctx.resBody || Buffer.alloc(0), ctx.method);
    } catch (err) {
      ctx.error = (err as Error).message;
      ctx.statusCode = 502;
      this.options.onLog?.(`h2 upstream error: ${ctx.error}`);
      ctx.resHeaders = { 'content-type': 'text/plain; charset=utf-8' };
      ctx.resBody = Buffer.from(`jproxy upstream error: ${ctx.error}`);
      writeH2ClientResponse(res, 502, ctx.resHeaders, ctx.resBody, ctx.method);
    } finally {
      finishContext(ctx);
      this.options.onCapture?.(ctx);
    }
  }

  private buildH2Url(req: Http2ServerRequest, isHttps: boolean): string {
    const path = String(req.headers[':path'] || '/');
    if (/^https?:\/\//i.test(path)) return path;
    const authority = String(req.headers[':authority'] || req.headers.host || 'localhost');
    const scheme = String(req.headers[':scheme'] || (isHttps ? 'https' : 'http'));
    return `${scheme}://${authority}${path.startsWith('/') ? path : `/${path}`}`;
  }

  private async handleConnect(req: IncomingMessage, clientSocket: Socket, head: Buffer): Promise<void> {
    const target = req.url || '';
    const { host, port } = splitHostPort(target);
    const authority = authorityFor(host, port);
    const ctx = createRequestContext({
      method: 'CONNECT',
      url: `https://${authority}/`,
      reqHeaders: req.headers,
      isHttps: true,
      remoteIp: clientSocket.remoteAddress,
      clientPort: clientSocket.remotePort
    });
    try {
      await this.engine.applyRequest(ctx);
    } catch {
      // 规则解析失败不应阻断隧道
    }
    const upstream = ctx.upstreamProxy || this.options.upstreamProxy;

    clientSocket.on('error', () => undefined);
    try {
      if (!this.mitmEnabled || !this.certManager || !this.tlsServer) {
        const upstreamSocket = await connectUpstream(
          `https://${authority}/`,
          upstream,
          ctx,
          transportOptions(this.options)
        );
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length) upstreamSocket.write(head);
        tunnel(clientSocket, upstreamSocket);
      } else {
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length) clientSocket.unshift(head);
        // 只限制 MITM 握手阶段：握手完成后必须移除计时器，否则空闲的长连接隧道会被误杀
        const responseTimeout = transportOptions(this.options).responseTimeout ?? 30_000;
        if (responseTimeout > 0 && Number.isFinite(responseTimeout)) {
          let timer = setTimeout(() => {
            if (!clientSocket.destroyed) clientSocket.destroy();
          }, responseTimeout);
          const refresh = () => {
            clearTimeout(timer);
            timer = setTimeout(() => {
              if (!clientSocket.destroyed) clientSocket.destroy();
            }, responseTimeout);
          };
          clientSocket.on('data', refresh);
          // TLSSocket._parent 指向被包装的原始 socket；只清理本连接对应的握手计时器
          const onSecure = (tlsSocket: tls.TLSSocket) => {
            const parent = (tlsSocket as tls.TLSSocket & { _parent?: Socket })._parent;
            if (parent !== clientSocket) return;
            clearTimeout(timer);
            clientSocket.off('data', refresh);
            this.tlsServer?.off('secureConnection', onSecure);
          };
          this.tlsServer.on('secureConnection', onSecure);
          clientSocket.once('close', () => {
            clearTimeout(timer);
            this.tlsServer?.off('secureConnection', onSecure);
          });
        }
        this.tlsServer.emit('connection', clientSocket);
      }
    } catch (err) {
      ctx.error = (err as Error).message;
      this.options.onLog?.(`CONNECT ${authority} failed: ${ctx.error}`);
      if (!clientSocket.destroyed) clientSocket.end(`HTTP/1.1 502 Bad Gateway\r\n\r\n${ctx.error}`);
    } finally {
      finishContext(ctx);
      this.options.onCapture?.(ctx);
    }
  }

  private async handleUpgrade(req: IncomingMessage, clientSocket: Socket, head: Buffer, isHttps: boolean): Promise<void> {
    const ctx = createRequestContext({
      method: req.method || 'GET',
      url: this.buildUrl(req, isHttps),
      reqHeaders: req.headers,
      isHttps,
      isWebSocket: true,
      remoteIp: clientSocket.remoteAddress,
      clientPort: clientSocket.remotePort
    });
    clientSocket.on('error', () => undefined);
    let tunnelled = false;
    let captured = false;
    let upstreamSocket: Socket | undefined;
    // 隧道建立后要等连接关闭再抓包，才能把 ctx.meta.wsFrames 中的帧一并交给 onCapture
    const captureOnce = () => {
      if (captured) return;
      captured = true;
      finishContext(ctx);
      this.options.onCapture?.(ctx);
    };
    try {
      await this.engine.applyRequest(ctx);
      // 规则/插件可通过 ctx.meta.wsRewrite 提供文本改写钩子；帧记录写入 ctx.meta.wsFrames
      const tap = new WebSocketFrameTap(ctx, { onLog: this.options.onLog });
      if (ctx.shortCircuit) {
        const headers = Object.entries(ctx.shortCircuit.headers)
          .map(([key, value]) => `${key}: ${value}`)
          .join('\r\n');
        clientSocket.write(
          `HTTP/1.1 ${ctx.shortCircuit.statusCode} Short Circuit\r\n${headers}\r\n\r\n`
        );
        clientSocket.end();
        captureOnce();
        return;
      }

      const targetUrl = ctx.upstreamUrl || ctx.url;
      const target = new URL(targetUrl);
      target.protocol = isHttps || target.protocol === 'wss:' ? 'wss:' : 'ws:';
      const timeouts = transportOptions(this.options);
      const socket = await connectUpstream(
        target.toString(),
        ctx.upstreamProxy || this.options.upstreamProxy,
        ctx,
        timeouts
      );
      upstreamSocket = socket;
      const host = ctx.reqHeaders.host || target.host;
      const headers = { ...ctx.reqHeaders, host };
      const lines = [
        `${ctx.method} ${target.pathname}${target.search} HTTP/1.1`,
        ...Object.entries(headers).map(([key, value]) => `${key}: ${value}`),
        '',
        ''
      ];
      socket.write(lines.join('\r\n'));
      if (head.length) socket.write(tap.consume('in', head));
      // 与反向代理一致：先校验上游 101（含 Sec-WebSocket-Accept）再开始双向转发
      const handshake = await readWebSocketUpgrade(socket, ctx.reqHeaders['sec-websocket-key'], timeouts.responseTimeout);
      clientSocket.write(handshake.header);
      const earlyFrames = tap.consume('out', handshake.rest);
      if (earlyFrames.length) clientSocket.write(earlyFrames);
      tunnel(socket, clientSocket, tap);
      socket.resume();
      tunnelled = true;
      if (socket.destroyed || clientSocket.destroyed) {
        captureOnce();
      } else {
        socket.once('close', captureOnce);
        clientSocket.once('close', captureOnce);
      }
    } catch (err) {
      ctx.error = (err as Error).message;
      upstreamSocket?.destroy();
      this.options.onLog?.(`WebSocket upgrade failed: ${ctx.error}`);
      if (!clientSocket.destroyed) clientSocket.end(`HTTP/1.1 502 Bad Gateway\r\n\r\n${ctx.error}`);
      captureOnce();
    } finally {
      if (!tunnelled) captureOnce();
    }
  }

  async close(): Promise<void> {
    try {
      for (const socket of this.sockets) socket.destroy();
      this.sockets.clear();
      // HTTP/2 server.close() 会等待会话结束；主动断开会话对应的 socket 避免 Linux 上清理挂住。
      for (const server of [this.h2cServer, this.mitmH2Server]) {
        (server as (http2.Http2Server | undefined) & { closeAllConnections?: () => void })?.closeAllConnections?.();
      }
      await Promise.all([
        new Promise<void>((resolve) => this.httpServer.close(() => resolve())),
        new Promise<void>((resolve) => this.mitmServer.close(() => resolve())),
        this.h2cServer?.listening
          ? new Promise<void>((resolve) => this.h2cServer!.close(() => resolve()))
          : Promise.resolve(),
        this.tlsServer
          ? new Promise<void>((resolve) => this.tlsServer!.close(() => resolve()))
          : Promise.resolve()
      ]);
    } finally {
      this.releaseHttp2Pool();
    }
  }
}

/** 便捷函数：创建并启动正向代理 */
export async function startForwardProxy(options: ForwardProxyOptions): Promise<ForwardProxy> {
  return new ForwardProxy(options).listen();
}

/** 类型守卫：在任何上下文中判断是否是抓包上下文 */
export function isRequestContext(value: unknown): value is RequestContext {
  return !!value && typeof value === 'object' && 'url' in value && 'matchedRules' in value;
}

