import fs from 'node:fs/promises';
import http from 'node:http';
import http2 from 'node:http2';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import type { AddressInfo } from 'node:net';
import { WebSocket, WebSocketServer } from 'ws';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CertificateManager,
  ForwardProxy,
  closeHttp2SessionPool,
  connectViaProxy,
  ensureCA,
  http2SessionPoolSize,
  registerPlugin,
  requestUpstream,
  startForwardProxy,
  startReverseProxy,
  unregisterPlugin
} from '../src/index';
import type { ForwardProxyOptions, RequestContext } from '../src/index';
import { createRequestContext } from '../src/proxy/context';
import {
  WebSocketFrameTap,
  readWebSocketUpgrade,
  validateWebSocketUpgrade,
  wsAccept,
  wsFramesFor,
  type WsFrameRecord,
  type WsRewriteHook
} from '../src/proxy/ws-frame';
import type { ForwardTimeoutOptions } from '../src/proxy/forward';

const cleanups: Array<() => Promise<void> | void> = [];
const WS_PLUGIN = 'ws-h2-test-plugin';

afterEach(async () => {
  unregisterPlugin(WS_PLUGIN);
  // 池化的 h2 上游连接必须显式销毁，否则 Linux 下 http2 server.close() 会一直等待会话关闭。
  closeHttp2SessionPool();
  for (const cleanup of cleanups.reverse()) await cleanup();
  cleanups.length = 0;
});

function listen(server: http.Server | http2.Http2Server | net.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port));
  });
}

function closeServer(server: http.Server | http2.Http2Server | net.Server): Promise<void> {
  return new Promise((resolve) => {
    (server as http.Server).closeAllConnections?.();
    server.close(() => resolve());
  });
}

function waitFor(predicate: () => boolean, timeoutMs = 1500): Promise<void> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = () => {
      if (predicate()) return resolve();
      if (Date.now() - started > timeoutMs) return reject(new Error('timed out waiting for condition'));
      setTimeout(tick, 10);
    };
    tick();
  });
}

function registerRewrite(hook: WsRewriteHook): void {
  registerPlugin({
    name: WS_PLUGIN,
    operators: [
      {
        name: 'wsRewriteTest',
        onRequest(_value, api) {
          api.ctx.meta.wsRewrite = hook;
        }
      }
    ]
  });
}

function proxyAgent(port: number): http.Agent {
  const agent = new http.Agent();
  agent.createConnection = (() => net.connect(port, '127.0.0.1')) as typeof agent.createConnection;
  return agent;
}

function openWs(url: string, agent?: http.Agent): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const client = new WebSocket(url, agent ? { agent } : undefined);
    client.once('open', () => resolve(client));
    client.once('error', reject);
  });
}

function nextMessage(client: WebSocket): Promise<string> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timeout waiting for WebSocket message')), 2000);
    client.once('message', (data) => {
      clearTimeout(timer);
      resolve(data.toString());
    });
  });
}

interface FrameOptions {
  fin?: boolean;
  masked?: boolean;
  mask?: Buffer;
  encoding?: '7' | '16' | '64';
}

function buildFrame(opcode: number, payload: string | Buffer, options: FrameOptions = {}): Buffer {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload, 'utf8');
  const masked = options.masked ?? false;
  const mask = options.mask || Buffer.from([0x11, 0x22, 0x33, 0x44]);
  const extra = masked ? 4 : 0;
  let header: Buffer;
  let offset: number;
  if (options.encoding === '64') {
    header = Buffer.alloc(10 + extra);
    header[1] = (masked ? 0x80 : 0) | 127;
    header.writeBigUInt64BE(BigInt(data.length), 2);
    offset = 10;
  } else if (options.encoding === '16') {
    header = Buffer.alloc(4 + extra);
    header[1] = (masked ? 0x80 : 0) | 126;
    header.writeUInt16BE(data.length, 2);
    offset = 4;
  } else {
    header = Buffer.alloc(2 + extra);
    header[1] = (masked ? 0x80 : 0) | data.length;
    offset = 2;
  }
  header[0] = (options.fin === false ? 0 : 0x80) | opcode;
  if (masked) mask.copy(header, offset);
  const body = Buffer.from(data);
  if (masked) for (let i = 0; i < body.length; i++) body[i] ^= mask[i % 4];
  return Buffer.concat([header, body]);
}

interface DecodedFrame {
  fin: boolean;
  opcode: number;
  masked: boolean;
  payload: Buffer;
}

function decodeFrames(input: Buffer): DecodedFrame[] {
  const frames: DecodedFrame[] = [];
  let offset = 0;
  while (offset + 2 <= input.length) {
    const first = input[offset++];
    const second = input[offset++];
    const masked = (second & 0x80) !== 0;
    let length = second & 0x7f;
    if (length === 126) {
      length = input.readUInt16BE(offset);
      offset += 2;
    } else if (length === 127) {
      length = Number(input.readBigUInt64BE(offset));
      offset += 8;
    }
    const mask = masked ? input.subarray(offset, offset + 4) : undefined;
    if (masked) offset += 4;
    const payload = Buffer.from(input.subarray(offset, offset + length));
    offset += length;
    if (mask) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
    frames.push({ fin: (first & 0x80) !== 0, opcode: first & 0x0f, masked, payload });
  }
  return frames;
}

function readStatusLine(socket: net.Socket, timeoutMs = 2000): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = '';
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('timeout waiting for status line'));
    }, timeoutMs);
    const cleanup = () => {
      clearTimeout(timer);
      socket.off('data', onData);
      socket.off('error', reject);
    };
    const onData = (chunk: Buffer) => {
      data += chunk.toString('latin1');
      if (!data.includes('\r\n\r\n')) return;
      cleanup();
      resolve(data.split('\r\n')[0]);
    };
    socket.on('data', onData);
    socket.once('error', reject);
  });
}

describe('WebSocket 帧 codec', () => {
  it('增量解析 7/16/64 位长度、掩码、分片与控制帧，并重写文本', () => {
    const ctx = createRequestContext({ method: 'GET', url: 'ws://127.0.0.1/ws', reqHeaders: {} });
    ctx.meta.wsRewrite = ((direction: string, text: string) => `${direction}:${text.toUpperCase()}`) as WsRewriteHook;
    const logs: string[] = [];
    const tap = new WebSocketFrameTap(ctx, { onLog: (message) => logs.push(message) });

    const binary = Buffer.from('binary'.repeat(40)); // 240 bytes -> 16-bit length
    const frames = Buffer.concat([
      buildFrame(0x2, binary, { masked: true, encoding: '16' }),
      buildFrame(0x9, Buffer.from([1, 2]), { masked: true }),
      buildFrame(0xa, Buffer.from([3, 4])),
      buildFrame(0x8, 'bye', { masked: true }),
      buildFrame(0x1, 'hello', { fin: false, masked: true }),
      buildFrame(0x0, 'world', { fin: true, masked: true, encoding: '64' })
    ]);
    const out = Buffer.concat([tap.consume('in', frames.subarray(0, 3)), tap.consume('in', frames.subarray(3))]);
    const decoded = decodeFrames(out);

    expect(decoded.map((frame) => frame.opcode)).toEqual([0x2, 0x9, 0xa, 0x8, 0x1, 0x0]);
    expect(decoded[0].masked).toBe(true);
    expect(decoded[0].payload.equals(binary)).toBe(true);
    expect(decoded[1].payload).toEqual(Buffer.from([1, 2]));
    expect(decoded[2].payload).toEqual(Buffer.from([3, 4]));
    expect(decoded[3].payload.toString()).toBe('bye');
    expect(decoded[4].fin).toBe(false);
    expect(decoded[4].payload.toString()).toBe('in:HELLO');
    expect(decoded[5].payload.toString()).toBe('in:WORLD');

    const records = ctx.meta.wsFrames as WsFrameRecord[];
    expect(records[0]).toMatchObject({ direction: 'in', opcode: 2, length: binary.length });
    expect(records[0].text).toBeUndefined();
    expect(records[1]).toMatchObject({ opcode: 9, length: 2 });
    expect(records[4]).toMatchObject({ opcode: 1, text: 'hello' });
    expect(records[5]).toMatchObject({ opcode: 0, text: 'world' });
    expect(logs.some((line) => line.startsWith('[ws] in opcode='))).toBe(true);
  });

  it('校验上游 101 状态码、Upgrade 头与 Sec-WebSocket-Accept', () => {
    const key = 'dGhlIHNhbXBsZSBub25jZQ==';
    const good =
      'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${wsAccept(key)}\r\n\r\n`;
    expect(() => validateWebSocketUpgrade(good, key)).not.toThrow();
    expect(() => validateWebSocketUpgrade(good.replace('101', '200'), key)).toThrow(/101/);
    expect(() => validateWebSocketUpgrade(good.replace(/Upgrade: websocket/i, 'Upgrade: h2c'), key)).toThrow(/Upgrade/);
    expect(() => validateWebSocketUpgrade(good, 'wrong-key')).toThrow(/Accept/);
  });

  it('声明超大帧或超长升级头时退化为原始透传，不保留缓冲', () => {
    const ctx = createRequestContext({ method: 'GET', url: 'ws://example.com/', reqHeaders: {} });
    const logs: string[] = [];
    const tap = new WebSocketFrameTap(ctx, { onLog: (message) => logs.push(message) });
    const header = Buffer.alloc(10);
    header[0] = 0x82;
    header[1] = 0x7f;
    header.writeBigUInt64BE(BigInt(16 * 1024 * 1024), 2);
    const raw = Buffer.concat([header, Buffer.from('raw-bytes')]);
    expect(tap.consume('in', raw).equals(raw)).toBe(true);
    expect(tap.consume('in', Buffer.from('more')).toString()).toBe('more');
    expect(wsFramesFor(ctx)).toHaveLength(0);
    expect(logs.some((line) => /too large/.test(line))).toBe(true);

    const handshakeCtx = createRequestContext({ method: 'GET', url: 'ws://example.com/', reqHeaders: {} });
    const withHandshake = new WebSocketFrameTap(handshakeCtx, { skipHttpResponse: true });
    const bigHeader = Buffer.concat([Buffer.from('HTTP/1.1 101 Switching Protocols\r\n'), Buffer.alloc(70 * 1024, 0x61)]);
    expect(withHandshake.consume('out', bigHeader).equals(bigHeader)).toBe(true);
    expect(withHandshake.consume('out', Buffer.from('tail')).toString()).toBe('tail');
  });

  it('读取 101 响应时限制头部大小并销毁 socket', async () => {
    const server = net.createServer((socket) => socket.write('x'.repeat(2048)));
    const port = await listen(server);
    cleanups.push(() => closeServer(server));
    const socket = net.connect(port, '127.0.0.1');
    cleanups.push(() => socket.destroy());
    await new Promise<void>((resolve) => socket.once('connect', resolve));
    await expect(readWebSocketUpgrade(socket, undefined, 1000, 128)).rejects.toThrow(/exceeds 128 bytes/);
    expect(socket.destroyed).toBe(true);
  });
});

describe('WebSocket 帧级抓包与改写', () => {
  it('正向代理记录双向帧并改写文本帧', async () => {
    const target = http.createServer();
    const wss = new WebSocketServer({ server: target });
    wss.on('connection', (socket) => socket.on('message', (data) => socket.send(`echo:${data.toString()}`)));
    const targetPort = await listen(target);
    cleanups.push(() => new Promise<void>((resolve) => wss.close(() => resolve())));
    cleanups.push(() => closeServer(target));

    const captures: RequestContext[] = [];
    const logs: string[] = [];
    registerRewrite((direction, text) => (direction === 'in' ? text.toUpperCase() : `out(${text})`));
    const proxy = await startForwardProxy({
      port: 0,
      mitm: false,
      rules: '127.0.0.1  wsRewriteTest://on',
      onCapture: (ctx) => captures.push(ctx),
      onLog: (message) => logs.push(message)
    });
    cleanups.push(() => proxy.close());
    const agent = proxyAgent(proxy.listeningPort);
    cleanups.push(() => agent.destroy());

    const client = await openWs(`ws://127.0.0.1:${targetPort}/ws`, agent);
    cleanups.push(() => client.terminate());
    client.send('hello');
    expect(await nextMessage(client)).toBe('out(echo:HELLO)');
    client.close();
    await waitFor(() => captures.length === 1);

    const frames = captures[0].meta.wsFrames as WsFrameRecord[];
    expect(frames.some((frame) => frame.direction === 'in' && frame.opcode === 1 && frame.text === 'hello')).toBe(true);
    expect(frames.some((frame) => frame.direction === 'out' && frame.opcode === 1 && frame.text === 'echo:HELLO')).toBe(
      true
    );
    expect(logs.some((line) => line.startsWith('[ws] '))).toBe(true);
  });

  it('正向代理保持分片边界并分别改写文本分片与续帧', async () => {
    const target = http.createServer();
    const wss = new WebSocketServer({ server: target });
    wss.on('connection', (socket) => socket.on('message', (data) => socket.send(`echo:${data.toString()}`)));
    const targetPort = await listen(target);
    cleanups.push(() => new Promise<void>((resolve) => wss.close(() => resolve())));
    cleanups.push(() => closeServer(target));

    const captures: RequestContext[] = [];
    registerRewrite((direction, text) => (direction === 'in' ? text.toUpperCase() : text));
    const proxy = await startForwardProxy({
      port: 0,
      mitm: false,
      rules: '127.0.0.1  wsRewriteTest://on',
      onCapture: (ctx) => captures.push(ctx)
    });
    cleanups.push(() => proxy.close());
    const agent = proxyAgent(proxy.listeningPort);
    cleanups.push(() => agent.destroy());

    const client = await openWs(`ws://127.0.0.1:${targetPort}/ws`, agent);
    cleanups.push(() => client.terminate());
    const echoed = nextMessage(client);
    client.send('frag-', { fin: false });
    client.send('ment', { fin: true });
    expect(await echoed).toBe('echo:FRAG-MENT');
    client.close();
    await waitFor(() => captures.length === 1);

    const frames = captures[0].meta.wsFrames as WsFrameRecord[];
    expect(frames.some((frame) => frame.direction === 'in' && frame.opcode === 1 && frame.text === 'frag-')).toBe(true);
    expect(frames.some((frame) => frame.direction === 'in' && frame.opcode === 0 && frame.text === 'ment')).toBe(true);
  });

  it('反向代理上游非 101 时返回 502 并写入 ctx.error', async () => {
    const bad = http.createServer((_req, res) => res.end('not a websocket'));
    bad.on('upgrade', (_req, socket) => {
      socket.write('HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n');
      socket.destroy();
    });
    const badPort = await listen(bad);
    cleanups.push(() => closeServer(bad));

    const captures: RequestContext[] = [];
    const logs: string[] = [];
    const proxy = await startReverseProxy({
      port: 0,
      routes: [{ path: '/ws', target: `ws://127.0.0.1:${badPort}` }],
      onCapture: (ctx) => captures.push(ctx),
      onLog: (message) => logs.push(message)
    });
    cleanups.push(() => proxy.close());

    const socket = net.connect(proxy.listeningPort, '127.0.0.1');
    cleanups.push(() => socket.destroy());
    await new Promise<void>((resolve) => socket.once('connect', resolve));
    socket.write(
      'GET /ws HTTP/1.1\r\n' +
        `Host: 127.0.0.1:${proxy.listeningPort}\r\n` +
        'Upgrade: websocket\r\nConnection: Upgrade\r\n' +
        'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n'
    );
    expect(await readStatusLine(socket)).toMatch(/HTTP\/1\.1 502/);
    await waitFor(() => captures.length === 1);
    expect(captures[0].error).toMatch(/101|upgrade/i);
    expect(logs.some((line) => /WebSocket upgrade failed/.test(line))).toBe(true);
  });
});

describe('客户端 HTTP/2', () => {
  it('h2c 代理请求应用规则流水线并复用 http2 上游 session', async () => {
    let sessions = 0;
    const upstream = http2.createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain', 'x-upstream': 'h2' });
      res.end(`upstream:${req.headers[':path']}`);
    });
    upstream.on('session', () => sessions++);
    const upstreamPort = await listen(upstream);
    cleanups.push(() => closeServer(upstream));

    const captures: RequestContext[] = [];
    const proxy = await startForwardProxy({
      port: 0,
      mitm: false,
      h2Port: 0,
      rules: `127.0.0.1  target://h2c://127.0.0.1:${upstreamPort}  resBody://h2-mocked  resHeaders://{"x-rule":"yes"}`,
      onCapture: (ctx) => captures.push(ctx)
    });
    cleanups.push(() => proxy.close());
    expect(proxy.h2ListeningPort).toBeGreaterThan(0);

    const client = http2.connect(`http://127.0.0.1:${proxy.h2ListeningPort}`);
    cleanups.push(() => client.destroy());
    const fetchOnce = (p: string) =>
      new Promise<{ body: string; headers: http2.IncomingHttpHeaders }>((resolve, reject) => {
        const req = client.request({
          ':method': 'GET',
          ':scheme': 'http',
          ':authority': `127.0.0.1:${upstreamPort}`,
          ':path': p
        });
        let body = '';
        let headers: http2.IncomingHttpHeaders = {};
        req.on('response', (incoming) => (headers = incoming));
        req.on('data', (chunk: Buffer) => (body += chunk.toString()));
        req.on('end', () => resolve({ body, headers }));
        req.on('error', reject);
        req.end();
      });

    const first = await fetchOnce('/first');
    const second = await fetchOnce('/second');
    expect(first.body).toBe('h2-mocked');
    expect(second.body).toBe('h2-mocked');
    expect(first.headers['x-rule']).toBe('yes');
    await waitFor(() => captures.length >= 2);
    expect(captures[0].httpVersion).toBe('2.0');
    expect(captures[0].resHeaders['x-rule']).toBe('yes');
    expect(captures[0].resBody?.toString()).toBe('h2-mocked');
    expect(sessions).toBe(1);
  });

  it('MITM TLS 通过 ALPN 协商 h2 并复用同一规则流水线', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'jproxy-ws-h2-'));
    cleanups.push(() => fs.rm(dir, { recursive: true, force: true }));
    const caPaths = await ensureCA(dir);
    const site = new CertificateManager(caPaths).sign('localhost');
    const target = https.createServer({ key: site.key, cert: site.cert }, (_req, res) => res.end('target-body'));
    const targetPort = await listen(target);
    cleanups.push(() => closeServer(target));

    const captures: RequestContext[] = [];
    const proxy = await startForwardProxy({
      port: 0,
      mitm: true,
      caDir: dir,
      rules: 'localhost  resBody://alpn-h2-ok',
      onCapture: (ctx) => captures.push(ctx)
    });
    cleanups.push(() => proxy.close());

    const ca = await fs.readFile(caPaths.cert);
    const raw = await connectViaProxy(`127.0.0.1:${proxy.listeningPort}`, 'localhost', targetPort);
    const secure = tls.connect({
      socket: raw,
      ca,
      servername: 'localhost',
      ALPNProtocols: ['h2'],
      rejectUnauthorized: true
    });
    cleanups.push(() => secure.destroy());
    await new Promise<void>((resolve, reject) => {
      secure.once('secureConnect', resolve);
      secure.once('error', reject);
    });
    expect(secure.alpnProtocol).toBe('h2');

    // 已完成 TLS + ALPN 协商，通过 createConnection 直接复用该 socket，避免二次 TLS 包装
    const client = http2.connect(`https://localhost:${targetPort}`, { createConnection: () => secure });
    cleanups.push(() => client.destroy());
    const body = await new Promise<string>((resolve, reject) => {
      const req = client.request({ ':method': 'GET', ':path': '/alpn', ':scheme': 'https' });
      let text = '';
      req.on('data', (chunk: Buffer) => (text += chunk.toString()));
      req.on('end', () => resolve(text));
      req.on('error', reject);
      req.end();
    });
    expect(body).toBe('alpn-h2-ok');
    expect(captures.some((ctx) => ctx.httpVersion === '2.0')).toBe(true);
  });
});

// 保留一次 http2 上游 session 复用的直接断言，确保超时/认证路径未被破坏
describe('http2 上游', () => {
  it('重复请求复用同一 session，且响应头与 body 完整', async () => {
    let sessions = 0;
    const upstream = http2.createServer((req, res) => {
      res.writeHead(200, { 'x-count': String(req.headers[':path']) });
      res.end(`ok:${req.headers[':path']}`);
    });
    upstream.on('session', () => sessions++);
    const port = await listen(upstream);
    cleanups.push(() => closeServer(upstream));

    for (const p of ['/a', '/b']) {
      const ctx = createRequestContext({ method: 'GET', url: `h2c://127.0.0.1:${port}${p}`, reqHeaders: {} });
      const response = await requestUpstream(ctx, undefined, { responseTimeout: 1500 });
      expect(response.body.toString()).toBe(`ok:${p}`);
    }
    expect(sessions).toBe(1);
  });
});

describe('共享监听与隧道生命周期回归', () => {
  it('非法 h2Port 不会创建 h2c 监听器', async () => {
    const proxy = new ForwardProxy({ port: 0, mitm: false, h2Port: NaN });
    cleanups.push(() => proxy.close());
    expect(proxy.h2ListeningPort).toBe(0);
    expect(await proxy.listenH2c()).toBe(0);
  });

  it('共享 listener 模式下 listenH2c 才启动 --h2-port 对应监听', async () => {
    const upstream = http.createServer((req, res) => res.end(`upstream:${req.url}`));
    const upstreamPort = await listen(upstream);
    cleanups.push(() => closeServer(upstream));

    const proxy = new ForwardProxy({ port: 0, mitm: false, h2Port: 0, rules: '' });
    await proxy.init();
    cleanups.push(() => proxy.close());
    const shared = http.createServer();
    const sockets = proxy.attach(shared, (_req, res) => res.end(), () => false);
    await new Promise<void>((resolve) => shared.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise<void>((resolve) => {
      for (const socket of sockets) socket.destroy();
      shared.close(() => resolve());
    }));
    expect(proxy.h2ListeningPort).toBe(0);

    const h2Port = await proxy.listenH2c();
    expect(h2Port).toBeGreaterThan(0);
    expect(proxy.h2ListeningPort).toBe(h2Port);
    const client = http2.connect(`http://127.0.0.1:${h2Port}`);
    cleanups.push(() => client.destroy());
    const body = await new Promise<string>((resolve, reject) => {
      const req = client.request({
        ':method': 'GET',
        ':scheme': 'http',
        ':authority': `127.0.0.1:${upstreamPort}`,
        ':path': '/attach'
      });
      let text = '';
      req.on('data', (chunk: Buffer) => (text += chunk.toString()));
      req.on('end', () => resolve(text));
      req.on('error', reject);
      req.end();
    });
    expect(body).toBe('upstream:/attach');
  });

  it('MITM 握手超时不会误杀握手完成后的空闲隧道', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'jproxy-ws-idle-'));
    cleanups.push(() => fs.rm(dir, { recursive: true, force: true }));
    const caPaths = await ensureCA(dir);
    const site = new CertificateManager(caPaths).sign('localhost');
    const target = https.createServer({ key: site.key, cert: site.cert }, (_req, res) => res.end('idle-ok'));
    const targetPort = await listen(target as unknown as http.Server);
    cleanups.push(() => closeServer(target as unknown as http.Server));

    const proxy = await startForwardProxy({
      port: 0,
      mitm: true,
      caDir: dir,
      responseTimeout: 250
    } as ForwardProxyOptions & ForwardTimeoutOptions);
    cleanups.push(() => proxy.close());
    const raw = await connectViaProxy(`127.0.0.1:${proxy.listeningPort}`, 'localhost', targetPort);
    cleanups.push(() => raw.destroy());
    const secure = tls.connect({
      socket: raw,
      ca: await fs.readFile(caPaths.cert),
      servername: 'localhost',
      rejectUnauthorized: true
    });
    cleanups.push(() => secure.destroy());
    await new Promise<void>((resolve, reject) => {
      secure.once('secureConnect', resolve);
      secure.once('error', reject);
    });
    // 空闲超过握手超时，连接必须仍然可用
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(secure.destroyed).toBe(false);
    const body = await new Promise<string>((resolve, reject) => {
      let text = '';
      const timer = setTimeout(() => reject(new Error('idle tunnel response timeout')), 2000);
      secure.on('data', (chunk: Buffer) => {
        text += chunk.toString();
        if (text.includes('idle-ok')) {
          clearTimeout(timer);
          resolve(text);
        }
      });
      secure.on('error', reject);
      secure.write(`GET /idle HTTP/1.1\r\nHost: localhost:${targetPort}\r\nConnection: close\r\n\r\n`);
    });
    expect(body).toContain('idle-ok');
  });

  it('正向代理校验上游 101 响应，非 101 时返回 502', async () => {
    const bad = http.createServer();
    bad.on('upgrade', (_req, socket) => {
      socket.write('HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n');
      socket.destroy();
    });
    const badPort = await listen(bad);
    cleanups.push(() => closeServer(bad));

    const proxy = await startForwardProxy({ port: 0, mitm: false });
    cleanups.push(() => proxy.close());
    const socket = net.connect(proxy.listeningPort, '127.0.0.1');
    cleanups.push(() => socket.destroy());
    await new Promise<void>((resolve) => socket.once('connect', resolve));
    socket.write(
      `GET http://127.0.0.1:${badPort}/ws HTTP/1.1\r\n` +
        `Host: 127.0.0.1:${badPort}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
        'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n'
    );
    expect(await readStatusLine(socket)).toMatch(/HTTP\/1\.1 502/);
  });

  it('代理 close() 释放池化的 h2 上游会话', async () => {
    const upstream = http2.createServer((_req, res) => res.end('ok'));
    const port = await listen(upstream);
    cleanups.push(() => closeServer(upstream));
    const proxy = await startForwardProxy({
      port: 0,
      mitm: false,
      rules: `127.0.0.1 target://h2c://127.0.0.1:${port}`
    });
    cleanups.push(() => proxy.close());
    const body = await new Promise<string>((resolve, reject) => {
      const req = http.request(
        { host: '127.0.0.1', port: proxy.listeningPort, path: `http://127.0.0.1:${port}/pool` },
        (res) => {
          let text = '';
          res.on('data', (chunk: Buffer) => (text += chunk.toString()));
          res.on('end', () => resolve(text));
        }
      );
      req.on('error', reject);
      req.end();
    });
    expect(body).toBe('ok');
    expect(http2SessionPoolSize()).toBe(1);
    await proxy.close();
    expect(http2SessionPoolSize()).toBe(0);
  });
});
