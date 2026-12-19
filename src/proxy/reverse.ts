/**
 * 反向代理：把本机端口映射到任意后端（http/https/http2/ws/wss），
 * 支持路径路由、Host 改写、TLS 终结，并复用规则引擎改写响应。
 * @module proxy/reverse
 */

import http from 'node:http';
import https from 'node:https';
import type { Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ProxyHandle, RequestContext, ReverseProxyOptions, ReverseRoute } from '../types';
import { RuleEngine } from '../rules/engine';
import { applyPlugins } from '../plugin/index';
import { createRequestContext, finishContext } from './context';
import { acquireHttp2Pool, connectUpstream, requestUpstream, writeClientResponse } from './upstream';
import { WebSocketFrameTap, readWebSocketUpgrade } from './ws-frame';

/** 双向转发并传播 error / close；可选 WebSocket 帧 tap 在两个方向上做抓包与改写 */
function tunnel(a: Socket, b: Socket, tap?: WebSocketFrameTap): void {
  const pipe = (from: Socket, to: Socket, direction: 'in' | 'out') => {
    from.on('data', (chunk: Buffer) => {
      const bytes = tap ? tap.consume(direction, Buffer.from(chunk)) : chunk;
      if (bytes.length && !to.destroyed) to.write(bytes);
    });
    from.on('error', () => to.destroy());
    from.on('close', () => to.destroy());
  };
  // a = 上游 socket，b = 客户端 socket
  pipe(a, b, 'out');
  pipe(b, a, 'in');
}

function selectRoute(routes: ReverseRoute[], pathname: string): ReverseRoute | undefined {
  const candidates = routes.filter((route) => {
    const prefix = route.path || '/';
    return prefix === '/' || pathname === prefix || pathname.startsWith(`${prefix.replace(/\/$/, '')}/`);
  });
  candidates.sort((a, b) => (b.path || '/').length - (a.path || '/').length);
  return candidates[0];
}

/** 把入站 URL 按路由前缀拼成目标 URL */
export function resolveTarget(route: ReverseRoute, incoming: URL): URL {
  const target = new URL(route.target);
  const prefix = route.path || '/';
  const rest = prefix === '/' || prefix === '*' ? incoming.pathname : incoming.pathname.slice(prefix.length);
  const base = target.pathname.replace(/\/$/, '');
  target.pathname = `${base}/${rest.replace(/^\//, '')}` || '/';
  target.search = incoming.search;
  return target;
}

export class ReverseProxy implements ProxyHandle {
  readonly engine: RuleEngine;
  private readonly options: ReverseProxyOptions;
  private readonly server: http.Server | https.Server;
  private readonly sockets = new Set<Duplex>();
  private readonly releaseHttp2Pool: () => void;
  private port = 0;

  constructor(options: ReverseProxyOptions) {
    this.options = options;
    this.releaseHttp2Pool = acquireHttp2Pool();
    this.engine = new RuleEngine({ raw: options.rules, values: options.values, onLog: options.onLog });
    applyPlugins(this.engine);

    const handler = (req: IncomingMessage, res: ServerResponse) => void this.handleHttp(req, res);
    this.server = options.tls
      ? https.createServer({ cert: options.tls.cert, key: options.tls.key }, handler)
      : http.createServer(handler);
    this.server.on('upgrade', (req, socket, head) => void this.handleUpgrade(req, socket as Socket, head));
    this.server.on('connection', (socket) => {
      this.sockets.add(socket);
      socket.on('close', () => this.sockets.delete(socket));
    });
    this.server.on('clientError', (_err, socket) => {
      if (!socket.destroyed) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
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

  private createContext(req: IncomingMessage, url: URL, isWebSocket = false): RequestContext {
    return createRequestContext({
      method: req.method || 'GET',
      url: url.toString(),
      reqHeaders: req.headers,
      isHttps: !!this.options.tls,
      isWebSocket,
      remoteIp: req.socket.remoteAddress,
      clientPort: req.socket.remotePort
    });
  }

  private routeFor(ctx: RequestContext): { route: ReverseRoute; target: URL } | undefined {
    const incoming = new URL(ctx.url);
    const route = selectRoute(this.options.routes, incoming.pathname);
    if (!route) return undefined;
    return { route, target: resolveTarget(route, incoming) };
  }

  private async handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const incoming = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const ctx = this.createContext(req, incoming);
    ctx.reqBody = Buffer.concat(chunks);

    try {
      await this.engine.applyRequest(ctx);
      const matched = this.routeFor(ctx);
      if (!matched) throw new Error(`no reverse route for ${incoming.pathname}`);
      const { route, target } = matched;
      ctx.upstreamUrl = target.toString();
      if (route.changeOrigin !== false) ctx.reqHeaders.host = target.host;
      for (const [key, value] of Object.entries(route.headers || {})) ctx.reqHeaders[key.toLowerCase()] = value;

      if (ctx.shortCircuit) {
        ctx.statusCode = ctx.shortCircuit.statusCode;
        ctx.resHeaders = ctx.shortCircuit.headers;
        ctx.resBody = ctx.shortCircuit.body;
      } else {
        const response = await requestUpstream(ctx);
        ctx.statusCode = response.statusCode;
        ctx.resHeaders = response.headers;
        ctx.resBody = response.body;
        await this.engine.applyResponse(ctx);
      }
      writeClientResponse(res, ctx.statusCode, ctx.resHeaders, ctx.resBody || Buffer.alloc(0), ctx.method);
    } catch (err) {
      ctx.error = (err as Error).message;
      ctx.statusCode = 502;
      ctx.resHeaders = { 'content-type': 'text/plain; charset=utf-8' };
      ctx.resBody = Buffer.from(`jproxy reverse proxy: ${ctx.error}`);
      writeClientResponse(res, 502, ctx.resHeaders, ctx.resBody, ctx.method);
    } finally {
      finishContext(ctx);
      this.options.onCapture?.(ctx);
    }
  }

  private async handleUpgrade(req: IncomingMessage, clientSocket: Socket, head: Buffer): Promise<void> {
    const incoming = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const ctx = this.createContext(req, incoming, true);
    clientSocket.on('error', () => undefined);
    let upstreamSocket: Socket | undefined;
    let tunnelled = false;
    let captured = false;
    // 隧道建立后等连接关闭再抓包，确保 ctx.meta.wsFrames 已填充
    const captureOnce = () => {
      if (captured) return;
      captured = true;
      finishContext(ctx);
      this.options.onCapture?.(ctx);
    };
    try {
      await this.engine.applyRequest(ctx);
      const tap = new WebSocketFrameTap(ctx, { onLog: this.options.onLog });
      const matched = this.routeFor(ctx);
      if (!matched) throw new Error(`no reverse route for ${incoming.pathname}`);
      const { route, target } = matched;
      target.protocol = target.protocol === 'https:' || target.protocol === 'http2:' ? 'wss:' : 'ws:';
      ctx.upstreamUrl = target.toString();
      if (route.changeOrigin !== false) ctx.reqHeaders.host = target.host;

      const socket = await connectUpstream(ctx.upstreamUrl, undefined, ctx);
      upstreamSocket = socket;
      socket.on('error', () => undefined);
      const lines = [
        `${ctx.method} ${target.pathname}${target.search} HTTP/1.1`,
        ...Object.entries(ctx.reqHeaders).map(([key, value]) => `${key}: ${value}`),
        '',
        ''
      ];
      socket.write(lines.join('\r\n'));
      if (head.length) socket.write(tap.consume('in', head));
      // 必须先确认 101 响应合法，才开始双向转发
      const handshake = await readWebSocketUpgrade(socket, ctx.reqHeaders['sec-websocket-key']);
      clientSocket.write(handshake.header);
      const earlyFrames = tap.consume('out', handshake.rest);
      if (earlyFrames.length) clientSocket.write(earlyFrames);
      tunnel(socket, clientSocket, tap);
      tunnelled = true;
      if (socket.destroyed || clientSocket.destroyed) {
        captureOnce();
      } else {
        socket.once('close', captureOnce);
        clientSocket.once('close', captureOnce);
      }
      socket.resume();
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
      await new Promise<void>((resolve) => this.server.close(() => resolve()));
    } finally {
      this.releaseHttp2Pool();
    }
  }
}

export async function startReverseProxy(options: ReverseProxyOptions): Promise<ReverseProxy> {
  return new ReverseProxy(options).listen();
}
