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
import { connectUpstream, requestUpstream, writeClientResponse } from './upstream';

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
  private port = 0;

  constructor(options: ReverseProxyOptions) {
    this.options = options;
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
    try {
      await this.engine.applyRequest(ctx);
      const matched = this.routeFor(ctx);
      if (!matched) throw new Error(`no reverse route for ${incoming.pathname}`);
      const { route, target } = matched;
      target.protocol = target.protocol === 'https:' || target.protocol === 'http2:' ? 'wss:' : 'ws:';
      ctx.upstreamUrl = target.toString();
      if (route.changeOrigin !== false) ctx.reqHeaders.host = target.host;

      const socket = await connectUpstream(ctx.upstreamUrl, undefined, ctx);
      const lines = [
        `${ctx.method} ${target.pathname}${target.search} HTTP/1.1`,
        ...Object.entries(ctx.reqHeaders).map(([key, value]) => `${key}: ${value}`),
        '',
        ''
      ];
      socket.write(lines.join('\r\n'));
      if (head.length) socket.write(head);
      socket.pipe(clientSocket);
      clientSocket.pipe(socket);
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
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }
}

export async function startReverseProxy(options: ReverseProxyOptions): Promise<ReverseProxy> {
  return new ReverseProxy(options).listen();
}
