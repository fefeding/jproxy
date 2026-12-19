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

/** 默认连接超时 10s、响应/握手超时 30s；设置为 0 可关闭对应超时 */
const DEFAULT_CONNECT_TIMEOUT = 10_000;
const DEFAULT_RESPONSE_TIMEOUT = 30_000;

export interface UpstreamResponse {
  statusCode: number;
  headers: Record<string, string>;
  body: Buffer;
}

export interface UpstreamOptions {
  rejectUnauthorized?: boolean;
  /** TCP 连接建立超时（毫秒） */
  connectTimeout?: number;
  /** 等待响应头 / 响应体 / 握手的最大空闲时间（毫秒） */
  responseTimeout?: number;
}

interface ProxyEndpoint {
  host: string;
  port: number;
  /** 形如 `Basic dXNlcjpwYXNz`，仅用于代理请求 */
  authHeader?: string;
}

function decodeCredential(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

/** 解析代理地址中的 user:pass@ 前缀，避免把凭据误当作主机名 */
function parseUpstreamProxy(proxy: string): ProxyEndpoint {
  let text = proxy.trim();
  let authHeader: string | undefined;
  const at = text.lastIndexOf('@');
  if (at !== -1) {
    const raw = text.slice(0, at).replace(/^[a-z][a-z\d+.-]*:\/\//i, '');
    text = text.slice(at + 1);
    const colon = raw.indexOf(':');
    const username = decodeCredential(colon === -1 ? raw : raw.slice(0, colon));
    const password = decodeCredential(colon === -1 ? '' : raw.slice(colon + 1));
    authHeader = `Basic ${Buffer.from(`${username}:${password}`, 'utf8').toString('base64')}`;
  }
  const address = normalizeProxyAddress(text, 80);
  return { ...address, authHeader };
}

/** URL.hostname 对 IPv6 保留方括号，而 net.connect / tls.connect 需要裸地址 */
function cleanHost(host: string): string {
  return host.replace(/^\[|\]$/g, '');
}

/** 保证 Promise 只 settle 一次；后续 aborted / close / error 事件被安全忽略 */
function guard<T>(
  resolve: (value: T) => void,
  reject: (err: Error) => void
): [(value: T) => void, (err: Error) => void] {
  let settled = false;
  return [
    (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    },
    (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    }
  ];
}

function startTimer(timeout: number, message: string, onTimeout: (err: Error) => void): NodeJS.Timeout | undefined {
  if (!Number.isFinite(timeout) || timeout <= 0) return undefined;
  return setTimeout(() => onTimeout(new Error(message)), timeout);
}

/** 连接建立阶段限时；连接后改为 socket 空闲超时，避免误伤长连接隧道 */
function applyRequestTimeouts(req: http.ClientRequest, connectTimeout: number, responseTimeout: number): () => void {
  const timer = startTimer(connectTimeout, `upstream connect timeout after ${connectTimeout}ms`, (err) =>
    req.destroy(err)
  );
  const onSocket = () => {
    if (timer) clearTimeout(timer);
    if (Number.isFinite(responseTimeout) && responseTimeout > 0) {
      req.setTimeout(responseTimeout, () => req.destroy(new Error(`upstream response timeout after ${responseTimeout}ms`)));
    }
  };
  if (req.socket) onSocket();
  else req.once('socket', onSocket);
  return () => {
    if (timer) clearTimeout(timer);
  };
}

function collect(
  res: http.IncomingMessage,
  resolve: (value: UpstreamResponse) => void,
  reject: (err: Error) => void,
  responseTimeout = DEFAULT_RESPONSE_TIMEOUT
): void {
  const chunks: Buffer[] = [];
  let settled = false;
  let timer: NodeJS.Timeout | undefined;
  // 响应超时按「空闲」计算：每收到一块数据重新计时，慢速大响应不会被总时长误杀
  const arm = (): void => {
    if (timer) clearTimeout(timer);
    timer = startTimer(responseTimeout, `upstream response timeout after ${responseTimeout}ms`, (err) =>
      res.destroy(err)
    );
  };
  const finish = (fn: () => void) => {
    if (settled) return;
    settled = true;
    if (timer) clearTimeout(timer);
    fn();
  };
  arm();
  res.on('data', (chunk: Buffer) => {
    chunks.push(Buffer.from(chunk));
    arm();
  });
  res.on('end', () => {
    finish(() =>
      resolve({
        statusCode: res.statusCode || 502,
        headers: lowerHeaders(res.headers as Record<string, string | string[] | undefined>),
        body: Buffer.concat(chunks)
      })
    );
  });
  // aborted / close 也必须让 Promise settle，否则半开连接会永久挂住调用方
  res.on('aborted', () => finish(() => reject(new Error('upstream response aborted'))));
  res.on('close', () => finish(() => reject(new Error('upstream response closed before completion'))));
  res.on('error', (err: Error) => finish(() => reject(err)));
}

/** 通过 HTTP 代理建立到目标的 TCP 隧道（CONNECT） */
export function connectViaProxy(
  proxy: string,
  targetHost: string,
  targetPort: number,
  options: UpstreamOptions = {}
): Promise<net.Socket> {
  const { host: proxyHost, port, authHeader } = parseUpstreamProxy(proxy);
  const target = cleanHost(targetHost);
  const host = cleanHost(proxyHost);
  const connectTimeout = options.connectTimeout ?? DEFAULT_CONNECT_TIMEOUT;
  const responseTimeout = options.responseTimeout ?? DEFAULT_RESPONSE_TIMEOUT;
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, host);
    let settled = false;
    let connectTimer: NodeJS.Timeout | undefined;
    let responseTimer: NodeJS.Timeout | undefined;
    const clearTimers = () => {
      if (connectTimer) clearTimeout(connectTimer);
      if (responseTimer) clearTimeout(responseTimer);
    };
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      clearTimers();
      socket.destroy();
      reject(err);
    };
    const onError = (err: Error) => fail(err);
    const onClose = () => fail(new Error('upstream proxy closed connection before CONNECT result'));
    connectTimer = startTimer(connectTimeout, `upstream proxy connect timeout after ${connectTimeout}ms`, fail);
    socket.once('error', onError);
    socket.once('close', onClose);
    socket.once('connect', () => {
      if (connectTimer) clearTimeout(connectTimer);
      connectTimer = undefined;
      responseTimer = startTimer(responseTimeout, `upstream proxy CONNECT timeout after ${responseTimeout}ms`, fail);
      const authority = net.isIP(target) === 6 ? `[${target}]` : target;
      const authorization = authHeader ? `Proxy-Authorization: ${authHeader}\r\n` : '';
      socket.write(
        `CONNECT ${authority}:${targetPort} HTTP/1.1\r\n` +
          `Host: ${authority}:${targetPort}\r\n` +
          authorization +
          '\r\n'
      );
    });
    let buffer = '';
    socket.on('data', function onData(chunk: Buffer) {
      if (settled) return;
      buffer += chunk.toString('latin1');
      const end = buffer.indexOf('\r\n\r\n');
      if (end === -1) return;
      clearTimers();
      settled = true;
      socket.off('data', onData);
      socket.off('error', onError);
      socket.off('close', onClose);
      socket.on('error', () => undefined);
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
export function connectUpstream(
  targetUrl: string,
  upstreamProxy?: string,
  ctx?: RequestContext,
  options: UpstreamOptions = {}
): Promise<net.Socket> {
  const url = new URL(targetUrl);
  const port = Number(url.port) || (url.protocol === 'wss:' || url.protocol === 'https:' ? 443 : 80);
  const connectTimeout = options.connectTimeout ?? DEFAULT_CONNECT_TIMEOUT;
  const targetHost = cleanHost(url.hostname);
  const promise = upstreamProxy
    ? connectViaProxy(upstreamProxy, targetHost, port, options)
    : new Promise<net.Socket>((resolve, reject) => {
        const socket = net.connect(port, targetHost);
        let settled = false;
        let timer: NodeJS.Timeout | undefined;
        const fail = (err: Error) => {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          socket.destroy();
          reject(err);
        };
        timer = startTimer(connectTimeout, `connect timeout after ${connectTimeout}ms`, fail);
        socket.once('error', fail);
        socket.once('connect', () => {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          socket.off('error', fail);
          socket.on('error', () => undefined);
          rememberTarget(ctx, socket);
          resolve(socket);
        });
      });
  return promise.catch((err: Error) => {
    if (ctx) ctx.error = err.message;
    throw err;
  });
}

/** http2:// 上游的 session 池：按 target + TLS 校验策略复用，避免每请求重新握手 */
const h2SessionPool = new Map<string, http2.ClientHttp2Session>();
/** 使用会话池的代理实例数；降到 0 时销毁池化连接 */
let poolOwners = 0;

interface Http2Lease {
  session: http2.ClientHttp2Session;
  key: string;
}

function http2Target(url: URL): { scheme: string; authority: string } {
  const authority = `${cleanHost(url.hostname)}${url.port ? `:${url.port}` : ''}`;
  // http2:// 沿用历史 TLS 语义；h2c:// 使用 prior-knowledge 明文连接
  const scheme = url.protocol === 'http2:' || url.protocol === 'https:' ? 'https' : 'http';
  return { scheme, authority };
}

/** 获取可复用的 session；新建时保留原有的连接超时语义 */
function acquireHttp2Session(url: URL, options: UpstreamOptions, connectTimeout: number): Promise<Http2Lease> {
  const { scheme, authority } = http2Target(url);
  const rejectUnauthorized = options.rejectUnauthorized ?? false;
  const key = `${scheme}://${authority}|rejectUnauthorized=${rejectUnauthorized}`;
  const existing = h2SessionPool.get(key);
  if (existing && !existing.destroyed) return Promise.resolve({ session: existing, key });

  return new Promise((resolve, reject) => {
    let session: http2.ClientHttp2Session;
    try {
      session = http2.connect(`${scheme}://${authority}`, { rejectUnauthorized });
    } catch (err) {
      reject(err);
      return;
    }
    h2SessionPool.set(key, session);
    let settled = false;
    const drop = () => {
      if (h2SessionPool.get(key) === session) h2SessionPool.delete(key);
    };
    const timer = startTimer(connectTimeout, `HTTP/2 connect timeout after ${connectTimeout}ms`, (err) => {
      session.destroy(err);
      fail(err);
    });
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      drop();
      try {
        session.close();
      } catch {
        // 连接已销毁
      }
      reject(err);
    };
    session.once('connect', () => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve({ session, key });
    });
    session.once('error', fail);
    // 池化后的 session 生命周期长于单次请求：常驻 handler 淘汰坏连接并避免未捕获异常
    session.on('error', drop);
    session.on('close', drop);
  });
}

/**
 * 销毁所有池化的 HTTP/2 上游连接。进程退出、测试清理或需要立刻释放上游资源时调用。
 * 使用 destroy() 而非 close()，避免等待仍在传输的 stream 阻塞关闭。
 */
export function closeHttp2SessionPool(): void {
  for (const session of h2SessionPool.values()) {
    try {
      session.destroy();
    } catch {
      // 已经销毁的 session 无需处理
    }
  }
  h2SessionPool.clear();
}

/** 当前池化的上游 h2 会话数，供诊断与回归测试断言 */
export function http2SessionPoolSize(): number {
  return h2SessionPool.size;
}

/**
 * 登记一个会话池使用者（代理实例）。最后一个使用方关闭时自动销毁池化连接，
 * 避免生产进程关闭后残留的 h2 会话挂住事件循环；多实例共享时不会误杀其他实例的连接。
 */
export function acquireHttp2Pool(): () => void {
  poolOwners += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    poolOwners -= 1;
    if (poolOwners <= 0) closeHttp2SessionPool();
  };
}

/** 只在失败时淘汰 session；成功请求保留连接供下次复用 */
function releaseHttp2Session(lease: Http2Lease, broken: boolean): void {
  if (!broken) return;
  if (h2SessionPool.get(lease.key) === lease.session) h2SessionPool.delete(lease.key);
  try {
    lease.session.close();
  } catch {
    // 连接已销毁
  }
}

async function requestHttp2(
  url: URL,
  method: string,
  headers: Record<string, string>,
  body: Buffer | undefined,
  options: UpstreamOptions = {}
): Promise<UpstreamResponse> {
  const connectTimeout = options.connectTimeout ?? DEFAULT_CONNECT_TIMEOUT;
  const responseTimeout = options.responseTimeout ?? DEFAULT_RESPONSE_TIMEOUT;
  const { scheme, authority } = http2Target(url);
  const lease = await acquireHttp2Session(url, options, connectTimeout);

  return new Promise((resolve, reject) => {
    let req: http2.ClientHttp2Stream | undefined;
    let settled = false;
    let responseTimer: NodeJS.Timeout | undefined;
    // 超时按流上最后一次活动重新计时，避免长响应被绝对时长截断
    const arm = (): void => {
      if (responseTimer) clearTimeout(responseTimer);
      responseTimer = startTimer(responseTimeout, `HTTP/2 response timeout after ${responseTimeout}ms`, fail);
    };
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      if (responseTimer) clearTimeout(responseTimer);
      try {
        req?.close();
      } catch {
        // 流可能已关闭
      }
      releaseHttp2Session(lease, true);
      reject(err);
    };
    arm();
    const flat: Record<string, string> = {};
    const forbidden = new Set(['host', 'connection', 'transfer-encoding', 'keep-alive', 'upgrade', 'proxy-connection', 'http2-settings', 'te']);
    for (const [key, value] of Object.entries(headers)) {
      const lower = key.toLowerCase();
      // HTTP/2 禁止逐跳头与 host（已由 :authority 表达）
      if (lower.startsWith(':') || forbidden.has(lower)) continue;
      flat[lower] = value;
    }
    req = lease.session.request({
      ':method': method,
      ':scheme': scheme,
      ':authority': authority,
      // 规则里的 target://h2c://host:port 可能没有 pathname，HTTP/2 必须发送 '/'
      ':path': `${url.pathname || '/'}${url.search}`,
      ...flat
    });
    const chunks: Buffer[] = [];
    let statusCode = 200;
    let responseHeaders: Record<string, string> = {};
    req.on('response', (incoming) => {
      statusCode = Number(incoming[':status']) || 200;
      const plain: Record<string, string> = {};
      for (const [key, value] of Object.entries(incoming)) {
        if (!key.startsWith(':')) plain[key] = Array.isArray(value) ? value.join(', ') : String(value);
      }
      responseHeaders = plain;
      arm();
    });
    req.on('data', (chunk: Buffer) => {
      chunks.push(Buffer.from(chunk));
      arm();
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      if (responseTimer) clearTimeout(responseTimer);
      resolve({ statusCode, headers: responseHeaders, body: Buffer.concat(chunks) });
    });
    req.on('aborted', () => fail(new Error('HTTP/2 response aborted')));
    req.on('close', () => fail(new Error('HTTP/2 stream closed before completion')));
    req.on('error', fail);
    req.end(body);
  });
}

/** 发起上游请求并收集完整响应 */
export async function requestUpstream(
  ctx: RequestContext,
  upstreamProxy?: string,
  options: UpstreamOptions = {}
): Promise<UpstreamResponse> {
  try {
    return await performUpstreamRequest(ctx, upstreamProxy, options);
  } catch (err) {
    ctx.error = (err as Error).message;
    throw err;
  }
}

async function performUpstreamRequest(
  ctx: RequestContext,
  upstreamProxy: string | undefined,
  options: UpstreamOptions
): Promise<UpstreamResponse> {
  const url = new URL(ctx.upstreamUrl || ctx.url);
  const headers = { ...ctx.reqHeaders };
  // 代理凭据只能通过 Proxy-Authorization 发给代理，绝不透传到目标站点
  delete headers['proxy-authorization'];
  headers.host = headers.host || url.host;
  const body = ctx.reqBody && ctx.reqBody.length ? ctx.reqBody : undefined;
  const connectTimeout = options.connectTimeout ?? DEFAULT_CONNECT_TIMEOUT;
  const responseTimeout = options.responseTimeout ?? DEFAULT_RESPONSE_TIMEOUT;

  if (url.protocol === 'http2:' || url.protocol === 'h2c:') {
    return requestHttp2(url, ctx.method, headers, body, options);
  }

  const targetHost = cleanHost(url.hostname);
  if (upstreamProxy && (url.protocol === 'https:' || url.protocol === 'wss:')) {
    const rawSocket = await connectViaProxy(upstreamProxy, targetHost, Number(url.port) || 443, options);
    const secureSocket = tls.connect({
      socket: rawSocket,
      servername: net.isIP(targetHost) ? undefined : targetHost,
      rejectUnauthorized: options.rejectUnauthorized ?? false
    });
    return new Promise((resolve, reject) => {
      const [done, fail] = guard<UpstreamResponse>(resolve, reject);
      if (Number.isFinite(responseTimeout) && responseTimeout > 0) {
        secureSocket.setTimeout(responseTimeout, () =>
          secureSocket.destroy(new Error(`TLS handshake/response timeout after ${responseTimeout}ms`))
        );
      }
      secureSocket.once('error', fail);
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
          (res) => {
            clearConnectTimer();
            rememberTarget(ctx, res.socket);
            collect(res, done, fail, responseTimeout);
          }
        );
        const clearConnectTimer = applyRequestTimeouts(req, connectTimeout, responseTimeout);
        req.on('error', fail);
        req.end(body);
      });
    });
  }

  if (upstreamProxy) {
    const { host, port, authHeader } = parseUpstreamProxy(upstreamProxy);
    const proxyHeaders = { ...headers };
    if (authHeader) proxyHeaders['proxy-authorization'] = authHeader;
    return new Promise((resolve, reject) => {
      const [done, fail] = guard<UpstreamResponse>(resolve, reject);
      const req = http.request(
        {
          host,
          port,
          method: ctx.method,
          path: url.toString(),
          headers: proxyHeaders
        },
        (res) => {
          clearConnectTimer();
          rememberTarget(ctx, res.socket);
          collect(res, done, fail, responseTimeout);
        }
      );
      const clearConnectTimer = applyRequestTimeouts(req, connectTimeout, responseTimeout);
      req.on('error', fail);
      req.end(body);
    });
  }

  const isHttps = url.protocol === 'https:' || url.protocol === 'wss:';
  const transport = isHttps ? https : http;
  return new Promise((resolve, reject) => {
    const [done, fail] = guard<UpstreamResponse>(resolve, reject);
    const req = transport.request(
      {
        hostname: targetHost,
        port: url.port ? Number(url.port) : undefined,
        method: ctx.method,
        path: `${url.pathname}${url.search}`,
        headers,
        rejectUnauthorized: options.rejectUnauthorized ?? false
      },
      (res) => {
        clearConnectTimer();
        rememberTarget(ctx, res.socket);
        collect(res, done, fail, responseTimeout);
      }
    );
    const clearConnectTimer = applyRequestTimeouts(req, connectTimeout, responseTimeout);
    req.on('error', fail);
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
  // 统一写 content-length，避免空 body 响应依赖 connection close 语义；
  // 204/304 按 RFC 不得携带该头（HEAD 保留，用于表达本应返回的实体长度）
  if (statusCode !== 204 && statusCode !== 304) safeHeaders['content-length'] = String(body.length);
  else delete safeHeaders['content-length'];
  res.writeHead(statusCode, safeHeaders);
  res.end(method === 'HEAD' || statusCode === 204 || statusCode === 304 ? undefined : body);
}
