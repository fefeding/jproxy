/**
 * 正向代理：普通 HTTP 请求、HTTPS CONNECT（可选 MITM）、WebSocket 升级与 TCP 隧道。
 * 与规则引擎通过 RequestContext 交互，任何操作符都无需了解 socket 细节。
 * @module proxy/forward
 */

import http from 'node:http';
import net from 'node:net';
import tls from 'node:tls';
import type { Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ForwardProxyOptions, ProxyHandle, RequestContext } from '../types';
import { RuleEngine } from '../rules/engine';
import { applyPlugins } from '../plugin/index';
import { CertificateManager, defaultCADir } from '../cert/ca';
import { createRequestContext, finishContext } from './context';
import { connectUpstream, connectViaProxy, requestUpstream, writeClientResponse } from './upstream';

function splitHostPort(target: string): { host: string; port: number } {
  const match = /^(.+):(\d+)$/.exec(target);
  if (!match) return { host: target, port: 443 };
  return { host: match[1], port: Number(match[2]) };
}

function tunnel(a: Duplex, b: Duplex): void {
  const pipe = (from: Duplex, to: Duplex) => {
    from.on('data', (chunk: Buffer) => {
      if (!to.destroyed) to.write(chunk);
    });
    from.on('error', () => to.destroy());
    from.on('close', () => to.destroy());
  };
  pipe(a, b);
  pipe(b, a);
}

export class ForwardProxy implements ProxyHandle {
  readonly engine: RuleEngine;
  private readonly options: ForwardProxyOptions;
  private readonly httpServer: http.Server;
  private readonly mitmServer: http.Server;
  private tlsServer?: tls.Server;
  private certManager?: CertificateManager;
  private initialized = false;
  private port = 0;
  private readonly sockets = new Set<Duplex>();

  constructor(options: ForwardProxyOptions) {
    this.options = options;
    this.engine = new RuleEngine({ raw: options.rules, values: options.values, onLog: options.onLog });
    applyPlugins(this.engine);

    this.httpServer = http.createServer((req, res) => void this.handleHttp(req, res, false));
    this.httpServer.on('connect', (req, socket, head) => void this.handleConnect(req, socket as Socket, head));
    this.httpServer.on('upgrade', (req, socket, head) => void this.handleUpgrade(req, socket as Socket, head, false));

    // TLS 解密后的流量由这个普通 http.Server 解析，复用同一套 handleHttp
    this.mitmServer = http.createServer((req, res) => void this.handleHttp(req, res, true));
    this.mitmServer.on('upgrade', (req, socket, head) => void this.handleUpgrade(req, socket as Socket, head, true));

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

  /** 初始化 CA / TLS 资源；共享 listener 模式下只调用此方法，不创建额外监听。失败时允许重试。 */
  async init(): Promise<this> {
    if (this.initialized) return this;
    if (this.options.mitm !== false) {
      this.certManager = await CertificateManager.create(this.options.caDir || defaultCADir());
      const defaultCert = this.certManager.sign('localhost');
      this.tlsServer = tls.createServer(
        {
          key: defaultCert.key,
          cert: defaultCert.cert,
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
          this.mitmServer.emit('connection', socket);
        }
      );
      this.tlsServer.on('tlsClientError', () => undefined);
    }
    this.initialized = true;
    return this;
  }

  async listen(): Promise<this> {
    await this.init();
    await new Promise<void>((resolve, reject) => {
      this.httpServer.once('error', reject);
      this.httpServer.listen(this.options.port, this.options.host || '127.0.0.1', resolve);
    });
    const address = this.httpServer.address();
    this.port = typeof address === 'object' && address ? address.port : this.options.port;
    return this;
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
        const response = await requestUpstream(ctx, ctx.upstreamProxy || this.options.upstreamProxy);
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
      ctx.statusCode = 502;
      ctx.resHeaders = { 'content-type': 'text/plain; charset=utf-8' };
      ctx.resBody = Buffer.from(`jproxy upstream error: ${ctx.error}`);
      writeClientResponse(res, 502, ctx.resHeaders, ctx.resBody, ctx.method);
    } finally {
      finishContext(ctx);
      this.options.onCapture?.(ctx);
    }
  }

  private async handleConnect(req: IncomingMessage, clientSocket: Socket, head: Buffer): Promise<void> {
    const target = req.url || '';
    const { host, port } = splitHostPort(target);
    const ctx = createRequestContext({
      method: 'CONNECT',
      url: `https://${target}/`,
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
      if (!this.certManager || !this.tlsServer) {
        const upstreamSocket = upstream
          ? await connectViaProxy(upstream, host, port)
          : await new Promise<Socket>((resolve, reject) => {
              const socket = net.connect(port, host);
              socket.once('error', reject);
              socket.once('connect', () => {
                socket.off('error', reject);
                resolve(socket);
              });
            });
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length) upstreamSocket.write(head);
        tunnel(clientSocket, upstreamSocket);
      } else {
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length) clientSocket.unshift(head);
        this.tlsServer.emit('connection', clientSocket);
      }
    } catch (err) {
      ctx.error = (err as Error).message;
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
    try {
      await this.engine.applyRequest(ctx);
      if (ctx.shortCircuit) {
        const headers = Object.entries(ctx.shortCircuit.headers)
          .map(([key, value]) => `${key}: ${value}`)
          .join('\r\n');
        clientSocket.write(
          `HTTP/1.1 ${ctx.shortCircuit.statusCode} Short Circuit\r\n${headers}\r\n\r\n`
        );
        clientSocket.end();
        return;
      }

      const targetUrl = ctx.upstreamUrl || ctx.url;
      const target = new URL(targetUrl);
      target.protocol = isHttps || target.protocol === 'wss:' ? 'wss:' : 'ws:';
      const socket = await connectUpstream(target.toString(), ctx.upstreamProxy || this.options.upstreamProxy, ctx);
      const host = ctx.reqHeaders.host || target.host;
      const headers = { ...ctx.reqHeaders, host };
      const lines = [
        `${ctx.method} ${target.pathname}${target.search} HTTP/1.1`,
        ...Object.entries(headers).map(([key, value]) => `${key}: ${value}`),
        '',
        ''
      ];
      socket.write(lines.join('\r\n'));
      if (head.length) socket.write(head);
      tunnel(socket, clientSocket);
    } catch (err) {
      ctx.error = (err as Error).message;
      if (!clientSocket.destroyed) clientSocket.end(`HTTP/1.1 502 Bad Gateway\r\n\r\n${ctx.error}`);
    } finally {
      finishContext(ctx);
      this.options.onCapture?.(ctx);
    }
  }

  async close(): Promise<void> {
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
    await Promise.all([
      new Promise<void>((resolve) => this.httpServer.close(() => resolve())),
      new Promise<void>((resolve) => this.mitmServer.close(() => resolve())),
      this.tlsServer
        ? new Promise<void>((resolve) => this.tlsServer!.close(() => resolve()))
        : Promise.resolve()
    ]);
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

