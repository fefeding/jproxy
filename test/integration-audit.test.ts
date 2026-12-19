import dgram from 'node:dgram';
import http from 'node:http';
import http2 from 'node:http2';
import net from 'node:net';
import type { AddressInfo, Socket as NetSocket } from 'node:net';
import type { RemoteInfo } from 'node:dgram';
import { WebSocket, WebSocketServer } from 'ws';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CaptureStore,
  ManageServer,
  registerPlugin,
  startForwardProxy,
  startSocks5,
  unregisterPlugin
} from '../src/index';
import type { ForwardProxyOptions, RequestContext } from '../src/index';
import type { ForwardTimeoutOptions } from '../src/proxy/forward';
import type { WsRewriteHook } from '../src/proxy/ws-frame';

type Cleanup = () => Promise<void> | void;
type ListenTarget = http.Server | http2.Http2Server | net.Server;
const cleanups: Cleanup[] = [];
const pluginNames: string[] = [];

afterEach(async () => {
  for (const name of pluginNames.splice(0)) unregisterPlugin(name);
  const pending = cleanups.reverse();
  cleanups.length = 0;
  for (const cleanup of pending) {
    try {
      await cleanup();
    } catch {
      /* cleanup should never mask the assertion */
    }
  }
});

function listen(server: ListenTarget): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port));
  });
}

function closeServer(server: ListenTarget): Promise<void> {
  return new Promise((resolve) => {
    (server as http.Server).closeAllConnections?.();
    server.close(() => resolve());
  });
}

function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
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

function proxyAgent(port: number): http.Agent {
  const agent = new http.Agent();
  agent.createConnection = (() => net.connect(port, '127.0.0.1')) as typeof agent.createConnection;
  return agent;
}

function requestViaProxy(
  proxyPort: number,
  absoluteUrl: string,
  method = 'GET'
): Promise<{ status: number; body: string; headers: http.IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: proxyPort,
        method,
        path: absoluteUrl,
        headers: { host: new URL(absoluteUrl).host }
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () =>
          resolve({
            status: res.statusCode || 0,
            body: Buffer.concat(chunks).toString('utf8'),
            headers: res.headers
          })
        );
      }
    );
    req.once('error', reject);
    req.setTimeout(3000, () => req.destroy(new Error('proxy request timeout')));
    req.end();
  });
}

function openWs(url: string, agent: http.Agent): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const client = new WebSocket(url, { agent });
    client.once('open', () => resolve(client));
    client.once('error', reject);
  });
}

function nextMessage(client: WebSocket): Promise<string> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timeout waiting for WebSocket message')), 3000);
    client.once('message', (data) => {
      clearTimeout(timer);
      resolve(data.toString());
    });
  });
}

function registerWsRewriteOperator(pluginName: string): void {
  registerPlugin({
    name: pluginName,
    operators: [
      {
        name: 'qaWsRewrite',
        onRequest(value, api) {
          const prefix = value === 'special' ? 'special' : 'global';
          api.ctx.meta.wsRewrite = ((_direction: 'in' | 'out', text: string) => `${prefix}:${text}`) as WsRewriteHook;
        }
      }
    ]
  });
  pluginNames.push(pluginName);
}

const socksPending = new WeakMap<NetSocket, Buffer>();

function readExact(socket: NetSocket, size: number): Promise<Buffer> {
  let buffer = socksPending.get(socket) ?? Buffer.alloc(0);
  if (buffer.length >= size) {
    socksPending.set(socket, buffer.subarray(size));
    return Promise.resolve(buffer.subarray(0, size));
  }
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      socket.off('data', onData);
      socket.off('error', reject);
      socket.off('close', onClose);
    };
    const onData = (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length < size) return;
      cleanup();
      socksPending.set(socket, buffer.subarray(size));
      resolve(buffer.subarray(0, size));
    };
    const onClose = () => {
      cleanup();
      reject(new Error('socket closed during SOCKS5 handshake'));
    };
    socket.on('data', onData);
    socket.once('error', reject);
    socket.once('close', onClose);
  });
}

function connect(port: number): Promise<NetSocket> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1');
    socket.once('connect', () => resolve(socket));
    socket.once('error', reject);
  });
}

async function socksHandshake(socket: NetSocket, auth?: { username: string; password: string }): Promise<void> {
  const methods = auth ? [0x00, 0x02] : [0x00];
  socket.write(Buffer.from([0x05, methods.length, ...methods]));
  const selected = (await readExact(socket, 2))[1];
  expect(selected).toBe(auth ? 0x02 : 0x00);
  if (!auth) return;
  const user = Buffer.from(auth.username, 'utf8');
  const pass = Buffer.from(auth.password, 'utf8');
  socket.write(Buffer.concat([Buffer.from([0x01, user.length]), user, Buffer.from([pass.length]), pass]));
  expect(await readExact(socket, 2)).toEqual(Buffer.from([0x01, 0x00]));
}

async function udpAssociate(socket: NetSocket): Promise<number> {
  socket.write(Buffer.from([0x05, 0x03, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
  const head = await readExact(socket, 4);
  expect(head[0]).toBe(0x05);
  expect(head[1]).toBe(0x00);
  const atyp = head[3];
  if (atyp === 0x01) await readExact(socket, 4);
  else if (atyp === 0x04) await readExact(socket, 16);
  else if (atyp === 0x03) await readExact(socket, (await readExact(socket, 1))[0]);
  else throw new Error(`unexpected UDP reply ATYP ${atyp}`);
  return (await readExact(socket, 2)).readUInt16BE(0);
}

function udpFrame(host: string, port: number, data: Buffer): Buffer {
  const address = Buffer.from(host.split('.').map(Number));
  return Buffer.concat([
    Buffer.from([0x00, 0x00, 0x00, 0x01]),
    address,
    Buffer.from([(port >> 8) & 0xff, port & 0xff]),
    data
  ]);
}

function parseUdpReply(packet: Buffer): Buffer {
  expect(packet.subarray(0, 4)).toEqual(Buffer.from([0x00, 0x00, 0x00, 0x01]));
  return packet.subarray(10);
}

interface UdpEcho {
  port: number;
  received: string[];
}

async function startUdpEcho(): Promise<UdpEcho> {
  const socket = dgram.createSocket('udp4');
  const received: string[] = [];
  socket.on('message', (msg: Buffer, rinfo: RemoteInfo) => {
    received.push(msg.toString());
    socket.send(msg, rinfo.port, rinfo.address);
  });
  await new Promise<void>((resolve, reject) => {
    socket.once('error', reject);
    socket.bind(0, '127.0.0.1', resolve);
  });
  cleanups.push(() => new Promise<void>((resolve) => socket.close(() => resolve())));
  return { port: (socket.address() as AddressInfo).port, received };
}

function sendUdpThroughRelay(relayPort: number, echo: UdpEcho, payload: string): Promise<Buffer> {
  const client = dgram.createSocket('udp4');
  cleanups.push(() => new Promise<void>((resolve) => client.close(() => resolve())));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`UDP echo timeout for ${payload}`)), 3000);
    client.once('message', (msg: Buffer) => {
      clearTimeout(timer);
      resolve(parseUdpReply(msg));
    });
    client.send(udpFrame('127.0.0.1', echo.port, Buffer.from(payload)), relayPort, '127.0.0.1');
  });
}

interface SseState {
  buffer: string;
}

async function readSseUntil(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  decoder: TextDecoder,
  state: SseState,
  needle: string
): Promise<void> {
  const deadline = Date.now() + 3000;
  while (!state.buffer.includes(needle)) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error(`SSE timeout waiting for ${needle}`);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const result = await Promise.race([
      reader.read(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`SSE timeout waiting for ${needle}`)), remaining);
      })
    ]).finally(() => {
      if (timer) clearTimeout(timer);
    });
    if (result.done) throw new Error('SSE stream closed unexpectedly');
    state.buffer += decoder.decode(result.value, { stream: true });
  }
}

describe('QA audit: concurrent clients and abrupt disconnects', () => {
  it('keeps serving parallel HTTP clients when one client disconnects mid-response', async () => {
    const target = http.createServer((req, res) => {
      if (req.url?.startsWith('/slow')) {
        setTimeout(() => res.end('slow-done'), 150);
        return;
      }
      res.end(`fast:${req.url}`);
    });
    const targetPort = await listen(target);
    cleanups.push(() => closeServer(target));

    const captures: RequestContext[] = [];
    const proxy = await startForwardProxy({
      port: 0,
      mitm: false,
      onCapture: (ctx) => captures.push(ctx)
    });
    cleanups.push(() => proxy.close());

    const pending = Array.from({ length: 5 }, (_, index) =>
      requestViaProxy(proxy.listeningPort, `http://127.0.0.1:${targetPort}/fast?id=${index}`)
    );

    const aborted = http.request({
      host: '127.0.0.1',
      port: proxy.listeningPort,
      path: `http://127.0.0.1:${targetPort}/slow`,
      headers: { host: `127.0.0.1:${targetPort}` }
    });
    aborted.on('error', () => undefined);
    aborted.end();
    setTimeout(() => aborted.destroy(), 20);

    const results = await Promise.all(pending);
    expect(results.map((result) => result.status)).toEqual([200, 200, 200, 200, 200]);
    expect(results.map((result) => result.body)).toEqual([
      'fast:/fast?id=0',
      'fast:/fast?id=1',
      'fast:/fast?id=2',
      'fast:/fast?id=3',
      'fast:/fast?id=4'
    ]);
    await waitFor(() => captures.filter((ctx) => ctx.url.includes('/fast?id=')).length === 5);
    expect(captures.every((ctx) => ctx.endedAt !== undefined)).toBe(true);
  });

  it('isolates concurrent SOCKS5 UDP associations with distinct authenticated clients', async () => {
    const auth = { username: 'audit-user', password: 'audit-pass' };
    const echoA = await startUdpEcho();
    const echoB = await startUdpEcho();
    const captures: RequestContext[] = [];
    const socks = await startSocks5({
      port: 0,
      auth,
      rules: '* log://audit-udp',
      onCapture: (ctx) => captures.push(ctx)
    });
    cleanups.push(() => socks.close());

    const makeSession = async () => {
      const control = await connect(socks.listeningPort);
      cleanups.push(() => control.destroy());
      await socksHandshake(control, auth);
      return { control, relayPort: await udpAssociate(control) };
    };

    const [sessionA, sessionB] = await Promise.all([makeSession(), makeSession()]);
    expect(sessionA.control).not.toBe(sessionB.control);

    const [replyA, replyB] = await Promise.all([
      sendUdpThroughRelay(sessionA.relayPort, echoA, 'client-a'),
      sendUdpThroughRelay(sessionB.relayPort, echoB, 'client-b')
    ]);
    expect(replyA.toString()).toBe('client-a');
    expect(replyB.toString()).toBe('client-b');
    expect(echoA.received).toContain('client-a');
    expect(echoA.received).not.toContain('client-b');
    expect(echoB.received).toContain('client-b');

    sessionA.control.destroy();
    await new Promise((resolve) => setTimeout(resolve, 100));
    await waitFor(() => captures.length >= 2);
    expect(captures.every((ctx) => ctx.method === 'UDP' && ctx.matchedRules.length > 0)).toBe(true);
  });
});

describe('QA audit: rule precedence across protocols', () => {
  it('lets a path-specific rule override a wildcard WebSocket rewrite hook', async () => {
    registerWsRewriteOperator('qa-audit-ws-precedence');
    const target = http.createServer();
    const wss = new WebSocketServer({ server: target });
    wss.on('connection', (socket) => socket.on('message', (data) => socket.send(`echo:${data.toString()}`)));
    const targetPort = await listen(target);
    cleanups.push(() => new Promise<void>((resolve) => wss.close(() => resolve())));
    cleanups.push(() => closeServer(target));

    const captures: RequestContext[] = [];
    const proxy = await startForwardProxy({
      port: 0,
      mitm: false,
      rules: '* qaWsRewrite://global\n127.0.0.1/ws-special qaWsRewrite://special',
      onCapture: (ctx) => captures.push(ctx)
    });
    cleanups.push(() => proxy.close());
    const agent = proxyAgent(proxy.listeningPort);
    cleanups.push(() => agent.destroy());

    const [special, global] = await Promise.all([
      openWs(`ws://127.0.0.1:${targetPort}/ws-special`, agent),
      openWs(`ws://127.0.0.1:${targetPort}/ws-global`, agent)
    ]);
    cleanups.push(() => special.terminate());
    cleanups.push(() => global.terminate());

    const specialMessage = nextMessage(special);
    const globalMessage = nextMessage(global);
    special.send('hello');
    global.send('hello');
    expect(await specialMessage).toBe('special:echo:special:hello');
    expect(await globalMessage).toBe('global:echo:global:hello');

    special.close();
    global.close();
    await waitFor(() => captures.length === 2);
    const specialCapture = captures.find((ctx) => ctx.url.includes('/ws-special'));
    expect(specialCapture?.meta.wsFrames).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ direction: 'in', text: 'hello' }),
        expect.objectContaining({ direction: 'out', text: 'echo:special:hello' })
      ])
    );
  });

  it('applies matched rules and capture to concurrent SOCKS5 CONNECT tunnels', async () => {
    const target = http.createServer((req, res) => res.end(`connect:${req.url}`));
    const targetPort = await listen(target);
    cleanups.push(() => closeServer(target));

    const captures: RequestContext[] = [];
    const socks = await startSocks5({
      port: 0,
      rules: '* log://audit-connect',
      onCapture: (ctx) => captures.push(ctx)
    });
    cleanups.push(() => socks.close());

    const connectOnce = async (id: number): Promise<string> => {
      const socket = await connect(socks.listeningPort);
      cleanups.push(() => socket.destroy());
      await socksHandshake(socket);
      socket.write(
        Buffer.from([
          0x05, 0x01, 0x00, 0x01, 127, 0, 0, 1,
          (targetPort >> 8) & 0xff, targetPort & 0xff
        ])
      );
      expect((await readExact(socket, 10))[1]).toBe(0x00);
      return new Promise<string>((resolve, reject) => {
        let data = '';
        const timer = setTimeout(() => reject(new Error('CONNECT timeout')), 3000);
        socket.on('data', (chunk: Buffer) => {
          data += chunk.toString();
          if (!data.includes(`connect:/id-${id}`)) return;
          clearTimeout(timer);
          resolve(data);
        });
        socket.once('error', reject);
        socket.write(`GET /id-${id} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n`);
      });
    };

    const results = await Promise.all([connectOnce(1), connectOnce(2)]);
    expect(results.some((body) => body.includes('connect:/id-1'))).toBe(true);
    expect(results.some((body) => body.includes('connect:/id-2'))).toBe(true);
    await waitFor(() => captures.length === 2);
    expect(captures.every((ctx) => ctx.method === 'CONNECT' && ctx.matchedRules.length > 0)).toBe(true);
  });

  it('REGRESSION: forwards rule-rewritten reqBody for SOCKS5 UDP datagrams', async () => {
    const echo = await startUdpEcho();
    const captures: RequestContext[] = [];
    const socks = await startSocks5({
      port: 0,
      rules: '127.0.0.1  reqBody://rewritten-payload',
      onCapture: (ctx) => captures.push(ctx)
    });
    cleanups.push(() => socks.close());

    const control = await connect(socks.listeningPort);
    cleanups.push(() => control.destroy());
    await socksHandshake(control);
    const relayPort = await udpAssociate(control);
    expect((await sendUdpThroughRelay(relayPort, echo, 'original-payload')).toString()).toBe('rewritten-payload');

    await waitFor(() => captures.length === 1);
    expect(captures[0].reqBody?.toString()).toBe('rewritten-payload');
    expect(echo.received).toContain('rewritten-payload');
  });
});

describe('QA audit: management pause, SSE and export', () => {
  it('pauses real proxy captures, exports filtered HAR and preserves explicit id order', async () => {
    const target = http.createServer((req, res) => {
      if (req.url === '/bad') {
        res.writeHead(503, { 'content-type': 'text/plain' });
        res.end('bad');
        return;
      }
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('ok');
    });
    const targetPort = await listen(target);
    cleanups.push(() => closeServer(target));

    const captures = new CaptureStore();
    const proxy = await startForwardProxy({
      port: 0,
      mitm: false,
      rules: `127.0.0.1/bad  statusCode://503`,
      onCapture: (ctx) => captures.push(ctx)
    });
    cleanups.push(() => proxy.close());

    const manage = await new ManageServer({
      port: 0,
      engine: proxy.engine,
      captures
    }).listen();
    cleanups.push(() => manage.close());
    const base = `http://127.0.0.1:${manage.listeningPort}`;

    const ok = await requestViaProxy(proxy.listeningPort, `http://127.0.0.1:${targetPort}/ok`);
    const bad = await requestViaProxy(proxy.listeningPort, `http://127.0.0.1:${targetPort}/bad`);
    expect(ok.status).toBe(200);
    expect(bad.status).toBe(503);
    await waitFor(() => captures.size === 2);

    const controller = new AbortController();
    cleanups.push(() => controller.abort());
    const stream = await fetch(`${base}/api/events`, { signal: controller.signal });
    expect(stream.headers.get('content-type')).toContain('text/event-stream');
    const reader = stream.body!.getReader();
    const decoder = new TextDecoder();
    const state: SseState = { buffer: '' };
    await readSseUntil(reader, decoder, state, 'event: status');

    const paused = await fetch(`${base}/api/captures/pause`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ paused: true })
    });
    expect(paused.status).toBe(200);
    await readSseUntil(reader, decoder, state, '"change":"pause"');
    await readSseUntil(reader, decoder, state, '"capturesPaused":true');
    await reader.cancel().catch(() => undefined);

    await requestViaProxy(proxy.listeningPort, `http://127.0.0.1:${targetPort}/after-pause`);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(captures.size).toBe(2);
    expect(await (await fetch(`${base}/api/status`)).json()).toMatchObject({
      captures: 2,
      capturesPaused: true
    });

    const filteredHar = await (await fetch(`${base}/api/export?q=status:503`)).json();
    expect(filteredHar.log.entries).toHaveLength(1);
    expect(filteredHar.log.entries[0].request.url).toBe(`http://127.0.0.1:${targetPort}/bad`);

    const resumed = await fetch(`${base}/api/captures/pause`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ paused: false })
    });
    expect(resumed.status).toBe(200);
    await requestViaProxy(proxy.listeningPort, `http://127.0.0.1:${targetPort}/after-resume`);
    await waitFor(() => captures.size === 3);
  });

  it('REGRESSION: /api/export?ids= preserves explicit selection order', async () => {
    const target = http.createServer((req, res) => res.end(req.url || ''));
    const targetPort = await listen(target);
    cleanups.push(() => closeServer(target));

    const captures = new CaptureStore();
    const proxy = await startForwardProxy({
      port: 0,
      mitm: false,
      onCapture: (ctx) => captures.push(ctx)
    });
    cleanups.push(() => proxy.close());
    const manage = await new ManageServer({
      port: 0,
      engine: proxy.engine,
      captures
    }).listen();
    cleanups.push(() => manage.close());

    await requestViaProxy(proxy.listeningPort, `http://127.0.0.1:${targetPort}/first`);
    await new Promise((resolve) => setTimeout(resolve, 10));
    await requestViaProxy(proxy.listeningPort, `http://127.0.0.1:${targetPort}/second`);
    await waitFor(() => captures.size === 2);

    const first = captures.list().find((ctx) => ctx.url.endsWith('/first'))!;
    const second = captures.list().find((ctx) => ctx.url.endsWith('/second'))!;
    expect(first.startedAt).toBeLessThan(second.startedAt);
    const har = await (
      await fetch(`http://127.0.0.1:${manage.listeningPort}/api/export?ids=${second.id},${first.id}`)
    ).json();
    expect(har.log.entries.map((entry: { request: { url: string } }) => entry.request.url)).toEqual([
      `http://127.0.0.1:${targetPort}/second`,
      `http://127.0.0.1:${targetPort}/first`
    ]);
  });

  it('REGRESSION: records statusCode 502 when an h2c upstream times out', async () => {
    const hanging = http.createServer(() => undefined);
    const targetPort = await listen(hanging);
    cleanups.push(() => closeServer(hanging));

    const captures: RequestContext[] = [];
    const proxy = await startForwardProxy({
      port: 0,
      mitm: false,
      h2Port: 0,
      onCapture: (ctx) => captures.push(ctx),
      responseTimeout: 250
    } as ForwardProxyOptions & ForwardTimeoutOptions);
    cleanups.push(() => proxy.close());
    expect(proxy.h2ListeningPort).toBeGreaterThan(0);

    const client = http2.connect(`http://127.0.0.1:${proxy.h2ListeningPort}`);
    cleanups.push(() => client.destroy());
    const status = await new Promise<number>((resolve, reject) => {
      const req = client.request({
        ':method': 'GET',
        ':scheme': 'http',
        ':authority': `127.0.0.1:${targetPort}`,
        ':path': '/hang'
      });
      let settled = false;
      const timer = setTimeout(() => reject(new Error('h2c client timeout')), 3000);
      req.on('response', (headers) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(Number(headers[':status']));
      });
      req.on('error', (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      });
      req.end();
    });
    expect(status).toBe(502);

    await waitFor(() => captures.length === 1);
    expect(captures[0].error).toMatch(/timeout/);
    expect(captures[0].statusCode).toBe(502);
  });
});
