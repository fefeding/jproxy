/**
 * 上游连接层：直连、经上游 HTTP 代理、HTTP/2 上游，以及响应写回。
 * 与规则引擎无关，只负责把 RequestContext 变成真实网络请求。
 * @module proxy/upstream
 */

import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import http2 from 'node:http2';
import type { ServerResponse } from 'node:http';
import type { RequestContext } from '../types';
import { lowerHeaders, normalizeProxyAddress } from '../core/util';

export interface UpstreamResponse {
  statusCode: number;
  headers: Record<string, string>;
  body: Buffer;
}

export interface UpstreamOptions {
  rejectUnauthorized?: boolean;
}

function collect(
  res: http.IncomingMessage,
  resolve: (value: UpstreamResponse) => void,
  reject: (err: Error) => void
): void {
  const chunks: Buffer[] = [];
  res.on('data', (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
  res.on('end', () => {
    resolve({
      statusCode: res.statusCode || 502,
      headers: lowerHeaders(res.headers as Record<string, string | string[] | undefined>),
      body: Buffer.concat(chunks)
    });
  });
  res.on('error', reject);
}

/** 通过 HTTP 代理建立到目标的 TCP 隧道（CONNECT） */
export function connectViaProxy(proxy: string, targetHost: string, targetPort: number): Promise<net.Socket> {
  const address = normalizeProxyAddress(proxy, 80);
  return new Promise((resolve, reject) => {
    const socket = net.connect(address.port, address.host);
    const onError = (err: Error) => reject(err);
    socket.once('error', onError);
    socket.once('connect', () => {
      socket.write(
        `CONNECT ${targetHost}:${targetPort} HTTP/1.1\r\n` +
          `Host: ${targetHost}:${targetPort}\r\n\r\n`
      );
    });
    let buffer = '';
    socket.on('data', function onData(chunk: Buffer) {
      buffer += chunk.toString('latin1');
      const end = buffer.indexOf('\r\n\r\n');
      if (end === -1) return;
      socket.off('data', onData);
      socket.off('error', onError);
      const status = /^HTTP\/1\.[01] (\d{3})/.exec(buffer.slice(0, end));
      if (!status || Number(status[1]) !== 200) {
        socket.destroy();
        reject(new Error(`upstream proxy CONNECT failed: ${buffer.slice(0, end)}`));
        return;
      }
      if (buffer.length > end + 4) socket.unshift(Buffer.from(buffer.slice(end + 4), 'latin1'));
      resolve(socket);
    });
  });
}

/** 记录实际连接的对端地址，供抓包列表的「目标 IP / 端口」列展示 */
function rememberTarget(ctx: RequestContext | undefined, socket: net.Socket | undefined): void {
  if (!ctx || !socket) return;
  if (socket.remoteAddress) ctx.targetIp = socket.remoteAddress;
  if (socket.remotePort) ctx.targetPort = socket.remotePort;
}

/** 直连目标（可选经代理）建立 TCP 隧道，供 WebSocket / 纯 TCP 使用 */
export function connectUpstream(targetUrl: string, upstreamProxy?: string, ctx?: RequestContext): Promise<net.Socket> {
  const url = new URL(targetUrl);
  const port = Number(url.port) || (url.protocol === 'wss:' || url.protocol === 'https:' ? 443 : 80);
  if (upstreamProxy) return connectViaProxy(upstreamProxy, url.hostname, port);
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, url.hostname);
    socket.once('error', reject);
    socket.once('connect', () => {
      socket.off('error', reject);
      rememberTarget(ctx, socket);
      resolve(socket);
    });
  });
}

async function requestHttp2(
  url: URL,
  method: string,
  headers: Record<string, string>,
  body: Buffer | undefined
): Promise<UpstreamResponse> {
  return new Promise((resolve, reject) => {
    const authority = `${url.hostname}${url.port ? `:${url.port}` : ''}`;
    const scheme = url.protocol === 'http2:' || url.protocol === 'https:' ? 'https' : 'http';
    const session = http2.connect(`${scheme}://${authority}`);
    let settled = false;
    session.once('error', (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
    const flat: Record<string, string> = {};
    for (const [key, value] of Object.entries(headers)) flat[key.toLowerCase()] = value;
    const req = session.request({
      ':method': method,
      ':scheme': scheme,
      ':authority': authority,
      ':path': `${url.pathname}${url.search}`,
      ...flat
    });
    const chunks: Buffer[] = [];
    let statusCode = 200;
    let responseHeaders: Record<string, string> = {};
    req.on('response', (headers) => {
      statusCode = Number(headers[':status']) || 200;
      const plain: Record<string, string> = {};
      for (const [key, value] of Object.entries(headers)) {
        if (!key.startsWith(':')) plain[key] = Array.isArray(value) ? value.join(', ') : String(value);
      }
      responseHeaders = plain;
    });
    req.on('data', (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
    req.on('end', () => {
      if (settled) return;
      settled = true;
      session.close();
      resolve({ statusCode, headers: responseHeaders, body: Buffer.concat(chunks) });
    });
    req.on('error', (err) => {
      if (!settled) {
        settled = true;
        session.close();
        reject(err);
      }
    });
    req.end(body);
  });
}

/** 发起上游请求并收集完整响应 */
export async function requestUpstream(
  ctx: RequestContext,
  upstreamProxy?: string,
  options: UpstreamOptions = {}
): Promise<UpstreamResponse> {
  const url = new URL(ctx.upstreamUrl || ctx.url);
  const headers = { ...ctx.reqHeaders };
  headers.host = headers.host || url.host;
  const body = ctx.reqBody && ctx.reqBody.length ? ctx.reqBody : undefined;

  if (url.protocol === 'http2:') return requestHttp2(url, ctx.method, headers, body);

  if (upstreamProxy && (url.protocol === 'https:' || url.protocol === 'wss:')) {
    const address = normalizeProxyAddress(upstreamProxy, 80);
    const rawSocket = await connectViaProxy(upstreamProxy, url.hostname, Number(url.port) || 443);
    const secureSocket = tls.connect({
      socket: rawSocket,
      servername: url.hostname,
      rejectUnauthorized: options.rejectUnauthorized ?? false
    });
    return new Promise((resolve, reject) => {
      secureSocket.once('error', reject);
      secureSocket.once('secureConnect', () => {
        const agent = new http.Agent({ keepAlive: false });
        agent.createConnection = () => secureSocket;
        const req = http.request(
          {
            method: ctx.method,
            path: `${url.pathname}${url.search}`,
            headers,
            agent,
            createConnection: undefined
          },
          (res) => collect(res, resolve, reject)
        );
        req.on('error', reject);
        req.end(body);
      });
    });
  }

  if (upstreamProxy) {
    const address = normalizeProxyAddress(upstreamProxy, 80);
    return new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: address.host,
          port: address.port,
          method: ctx.method,
          path: url.toString(),
          headers
        },
        (res) => collect(res, resolve, reject)
      );
      req.on('error', reject);
      req.end(body);
    });
  }

  const isHttps = url.protocol === 'https:' || url.protocol === 'wss:';
  const transport = isHttps ? https : http;
  return new Promise((resolve, reject) => {
    const req = transport.request(
      {
        hostname: url.hostname,
        port: url.port ? Number(url.port) : undefined,
        method: ctx.method,
        path: `${url.pathname}${url.search}`,
        headers,
        rejectUnauthorized: options.rejectUnauthorized ?? false
      },
      (res) => {
        rememberTarget(ctx, res.socket);
        collect(res, resolve, reject);
      }
    );
    req.on('error', reject);
    req.end(body);
  });
}

/** 把结果写回客户端；HEAD / 204 / 304 不写响应体 */
export function writeClientResponse(
  res: ServerResponse,
  statusCode: number,
  headers: Record<string, string>,
  body: Buffer,
  method = 'GET'
): void {
  const safeHeaders = { ...headers };
  delete safeHeaders['transfer-encoding'];
  delete safeHeaders['connection'];
  // 统一写 content-length，避免空 body 响应依赖 connection close 语义
  safeHeaders['content-length'] = String(body.length);
  res.writeHead(statusCode, safeHeaders);
  res.end(method === 'HEAD' || statusCode === 204 || statusCode === 304 ? undefined : body);
}
