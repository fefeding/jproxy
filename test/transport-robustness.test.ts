import fs from 'node:fs/promises';
import http from 'node:http';
import http2 from 'node:http2';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import forge from 'node-forge';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CertificateManager,
  connectViaProxy,
  ensureCA,
  requestUpstream,
  startForwardProxy,
  startSocks5
} from '../src/index';
import type { ForwardProxyOptions } from '../src/index';
import { createRequestContext } from '../src/proxy/context';
import { splitHostPort, type ForwardTimeoutOptions } from '../src/proxy/forward';
import { normalizeCertHost, sanAltNamesForHost } from '../src/cert/ca';
import { encodeSocks5Endpoint } from '../src/proxy/socks5';

type Cleanup = () => Promise<void> | void;
const cleanups: Cleanup[] = [];
const openedSockets = new Set<net.Socket>();
const serverSockets = new Set<net.Socket>();

afterEach(async () => {
  for (const socket of openedSockets) socket.destroy();
  for (const socket of serverSockets) socket.destroy();
  openedSockets.clear();
  serverSockets.clear();
  const pending = cleanups.reverse();
  cleanups.length = 0;
  for (const cleanup of pending) await cleanup();
});

function listen(server: http.Server | net.Server, host = '127.0.0.1'): Promise<number> {
  server.on('connection', (socket) => {
    serverSockets.add(socket);
    socket.once('close', () => serverSockets.delete(socket));
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, host, () => resolve((server.address() as AddressInfo).port));
  });
}

function closeServer(server: http.Server | net.Server): Promise<void> {
  return new Promise((resolve) => {
    (server as http.Server).closeAllConnections?.();
    server.close(() => resolve());
  });
}

function trackSocket(socket: net.Socket): net.Socket {
  openedSockets.add(socket);
  socket.once('close', () => openedSockets.delete(socket));
  return socket;
}

function connect(port: number, host = '127.0.0.1'): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const socket = trackSocket(net.connect(port, host));
    socket.once('connect', () => resolve(socket));
    socket.once('error', reject);
  });
}

function readExact(socket: net.Socket, size: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let received = 0;
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`timeout reading ${size} bytes`));
    }, 2000);
    const cleanup = () => {
      clearTimeout(timer);
      socket.off('data', onData);
      socket.off('error', reject);
    };
    const onData = (chunk: Buffer) => {
      chunks.push(chunk);
      received += chunk.length;
      if (received < size) return;
      cleanup();
      const all = Buffer.concat(chunks);
      if (all.length > size) socket.unshift(all.subarray(size));
      resolve(all.subarray(0, size));
    };
    socket.on('data', onData);
    socket.once('error', reject);
  });
}

function readUntil(socket: net.Socket, marker: string, timeoutMs = 2000): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = '';
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`timeout waiting for ${marker}`));
    }, timeoutMs);
    const cleanup = () => {
      clearTimeout(timer);
      socket.off('data', onData);
      socket.off('error', reject);
    };
    const onData = (chunk: Buffer) => {
      data += chunk.toString();
      if (!data.includes(marker)) return;
      cleanup();
      resolve(data);
    };
    socket.on('data', onData);
    socket.once('error', reject);
  });
}

function authMessage(username: string, password: string): Buffer {
  const user = Buffer.from(username, 'utf8');
  const pass = Buffer.from(password, 'utf8');
  return Buffer.concat([Buffer.from([0x01, user.length]), user, Buffer.from([pass.length]), pass]);
}

function httpThroughProxy(proxyPort: number, targetUrl: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: proxyPort,
        method: 'GET',
        path: targetUrl,
        headers: { host: new URL(targetUrl).host }
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => resolve({ status: res.statusCode || 0, body: Buffer.concat(chunks).toString() }));
      }
    );
    req.on('error', reject);
    req.setTimeout(3000, () => req.destroy(new Error('client request timeout')));
    req.end();
  });
}

describe('SOCKS5 认证不得被降级绕过', () => {
  it('配置认证后，客户端只提供 0x00 时返回 0xff', async () => {
    const socks = await startSocks5({ port: 0, auth: { username: 'user', password: 'pass' } });
    cleanups.push(() => socks.close());
    const socket = await connect(socks.listeningPort);
    socket.write(Buffer.from([0x05, 0x01, 0x00]));
    expect((await readExact(socket, 2))[1]).toBe(0xff);
  });

  it('配置认证后，同时提供 0x00/0x02 时选择 0x02 并完成认证隧道', async () => {
    const target = http.createServer((_req, res) => res.end('socks-auth-ok'));
    const targetPort = await listen(target);
    cleanups.push(() => closeServer(target));
    const socks = await startSocks5({ port: 0, auth: { username: 'user', password: 'pass' } });
    cleanups.push(() => socks.close());

    const socket = await connect(socks.listeningPort);
    socket.write(Buffer.from([0x05, 0x02, 0x00, 0x02]));
    expect((await readExact(socket, 2))[1]).toBe(0x02);
    socket.write(authMessage('user', 'pass'));
    expect(await readExact(socket, 2)).toEqual(Buffer.from([0x01, 0x00]));

    socket.write(
      Buffer.from([0x05, 0x01, 0x00, 0x01, 127, 0, 0, 1, targetPort >> 8, targetPort & 0xff])
    );
    expect((await readExact(socket, 10))[1]).toBe(0x00);
    socket.write('GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n');
    expect(await readUntil(socket, 'socks-auth-ok')).toContain('socks-auth-ok');
  });

  it('未配置认证时仍接受 0x00（且不会选择 0x02）', async () => {
    const socks = await startSocks5({ port: 0 });
    cleanups.push(() => socks.close());
    const socket = await connect(socks.listeningPort);
    socket.write(Buffer.from([0x05, 0x02, 0x02, 0x00]));
    expect((await readExact(socket, 2))[1]).toBe(0x00);
  });

  it('用户名或密码错误时返回认证失败', async () => {
    const socks = await startSocks5({ port: 0, auth: { username: 'user', password: 'pass' } });
    cleanups.push(() => socks.close());
    const socket = await connect(socks.listeningPort);
    socket.write(Buffer.from([0x05, 0x01, 0x02]));
    expect((await readExact(socket, 2))[1]).toBe(0x02);
    socket.write(authMessage('user', 'wrong'));
    expect(await readExact(socket, 2)).toEqual(Buffer.from([0x01, 0x01]));
  });
});

describe('传输层超时与中断处理', () => {
  it('上游一直不响应时 requestUpstream 限时失败并写入 ctx.error', async () => {
    const hanging = http.createServer(() => undefined);
    const port = await listen(hanging);
    cleanups.push(() => closeServer(hanging));
    const ctx = createRequestContext({ method: 'GET', url: `http://127.0.0.1:${port}/`, reqHeaders: {} });
    const started = Date.now();
    await expect(requestUpstream(ctx, undefined, { connectTimeout: 150, responseTimeout: 150 })).rejects.toThrow(
      /timeout/
    );
    expect(Date.now() - started).toBeLessThan(2000);
    expect(ctx.error).toMatch(/timeout/);
  });

  it('响应体分块传输时按空闲时间而非总时长计时', async () => {
    const slow = http.createServer((_req, res) => {
      res.writeHead(200);
      let sent = 0;
      const timer = setInterval(() => {
        res.write('x');
        if (++sent === 5) {
          clearInterval(timer);
          res.end();
        }
      }, 40);
      res.on('close', () => clearInterval(timer));
    });
    const port = await listen(slow);
    cleanups.push(() => closeServer(slow));
    const ctx = createRequestContext({ method: 'GET', url: `http://127.0.0.1:${port}/`, reqHeaders: {} });
    // 总耗时约 200ms > 150ms，但每块间隔 40ms < 150ms，不应被判为超时
    const response = await requestUpstream(ctx, undefined, { responseTimeout: 150 });
    expect(response.body.toString()).toBe('xxxxx');
  });

  it('HTTP/2 响应流分块传输时按空闲时间重新计时', async () => {
    const slow = http2.createServer((_req, res) => {
      res.writeHead(200);
      let sent = 0;
      const timer = setInterval(() => {
        res.write('y');
        if (++sent === 5) {
          clearInterval(timer);
          res.end();
        }
      }, 40);
      res.on('close', () => clearInterval(timer));
    });
    const port = await listen(slow as unknown as http.Server);
    cleanups.push(() => closeServer(slow as unknown as http.Server));
    const ctx = createRequestContext({ method: 'GET', url: `h2c://127.0.0.1:${port}/`, reqHeaders: {} });
    const response = await requestUpstream(ctx, undefined, { responseTimeout: 150 });
    expect(response.body.toString()).toBe('yyyyy');
  });

  it('上游响应体中途 aborted 时 Promise 也会 settle', async () => {
    const aborting = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-length': '100' });
      res.write('partial');
      setTimeout(() => res.destroy(), 20);
    });
    const port = await listen(aborting);
    cleanups.push(() => closeServer(aborting));
    const ctx = createRequestContext({ method: 'GET', url: `http://127.0.0.1:${port}/`, reqHeaders: {} });
    await expect(requestUpstream(ctx, undefined, { responseTimeout: 1500 })).rejects.toThrow();
    expect(ctx.error).toBeTruthy();
  });

  it('HTTP/2 上游不响应时 requestHttp2 限时失败', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'jproxy-ca-h2-'));
    cleanups.push(() => fs.rm(dir, { recursive: true, force: true }));
    const site = new CertificateManager(await ensureCA(dir)).sign('localhost');
    const server = http2.createSecureServer({ key: site.key, cert: site.cert }, () => undefined);
    const port = await listen(server as unknown as http.Server);
    cleanups.push(() => closeServer(server as unknown as http.Server));
    const ctx = createRequestContext({ method: 'GET', url: `http2://localhost:${port}/`, reqHeaders: {} });
    const started = Date.now();
    await expect(
      requestUpstream(ctx, undefined, {
        connectTimeout: 200,
        responseTimeout: 200,
        rejectUnauthorized: false
      })
    ).rejects.toThrow(/timeout/);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(ctx.error).toMatch(/timeout/);
  });

  it('上游代理不回复 CONNECT 时 connectViaProxy 限时失败', async () => {
    const proxy = net.createServer(() => undefined);
    const port = await listen(proxy);
    cleanups.push(() => closeServer(proxy));
    const started = Date.now();
    await expect(
      connectViaProxy(`127.0.0.1:${port}`, 'example.test', 443, {
        connectTimeout: 150,
        responseTimeout: 150
      })
    ).rejects.toThrow(/timeout/);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('正向代理透传超时配置：挂起的上游返回 502 并记录日志', async () => {
    const timeoutOptions: ForwardTimeoutOptions = { connectTimeout: 150, responseTimeout: 150 };
    const logs: string[] = [];
    const captures: Array<{ error?: string }> = [];
    const hanging = http.createServer(() => undefined);
    const targetPort = await listen(hanging);
    cleanups.push(() => closeServer(hanging));
    const proxy = await startForwardProxy({
      port: 0,
      mitm: false,
      onLog: (message) => logs.push(message),
      onCapture: (ctx) => captures.push(ctx),
      ...timeoutOptions
    } as ForwardProxyOptions & ForwardTimeoutOptions);
    cleanups.push(() => proxy.close());

    const result = await httpThroughProxy(proxy.listeningPort, `http://127.0.0.1:${targetPort}/`);
    expect(result.status).toBe(502);
    expect(captures[0]?.error).toMatch(/timeout/);
    expect(logs.some((message) => /timeout/.test(message))).toBe(true);
  });

  it('MITM CONNECT 握手超时后销毁连接，不会永久挂起', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'jproxy-robustness-'));
    cleanups.push(() => fs.rm(dir, { recursive: true, force: true }));
    const proxy = await startForwardProxy({
      port: 0,
      mitm: true,
      caDir: dir,
      responseTimeout: 150
    } as ForwardProxyOptions & ForwardTimeoutOptions);
    cleanups.push(() => proxy.close());

    const socket = await connect(proxy.listeningPort);
    socket.write('CONNECT 127.0.0.1:1 HTTP/1.1\r\nHost: 127.0.0.1:1\r\n\r\n');
    expect(await readUntil(socket, '\r\n\r\n')).toContain('200 Connection Established');
    const closed = await new Promise<boolean>((resolve) => {
      socket.once('close', () => resolve(true));
      setTimeout(() => resolve(false), 1500);
    });
    expect(closed).toBe(true);
  });
});

describe('上游代理认证', () => {
  it('CONNECT 携带 Basic Proxy-Authorization 且能完成隧道', async () => {
    const target = http.createServer((_req, res) => res.end('tunnel-ok'));
    const targetPort = await listen(target);
    cleanups.push(() => closeServer(target));

    let seenRequestLine = '';
    let seenAuthorization = '';
    const proxy = net.createServer((client) => {
      let buffer = '';
      client.on('data', function onData(chunk: Buffer) {
        buffer += chunk.toString('latin1');
        const end = buffer.indexOf('\r\n\r\n');
        if (end === -1) return;
        client.off('data', onData);
        seenRequestLine = buffer.slice(0, buffer.indexOf('\r\n'));
        seenAuthorization = /proxy-authorization:\s*([^\r\n]+)/i.exec(buffer.slice(0, end))?.[1] || '';
        const upstream = net.connect(targetPort, '127.0.0.1');
        upstream.once('connect', () => {
          client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
          if (buffer.length > end + 4) upstream.write(Buffer.from(buffer.slice(end + 4), 'latin1'));
          upstream.pipe(client);
          client.pipe(upstream);
        });
      });
    });
    const proxyPort = await listen(proxy);
    cleanups.push(() => closeServer(proxy));

    const socket = await connectViaProxy(`http://user:pass@127.0.0.1:${proxyPort}`, '127.0.0.1', targetPort, {
      responseTimeout: 1500
    });
    trackSocket(socket);
    expect(seenRequestLine).toBe(`CONNECT 127.0.0.1:${targetPort} HTTP/1.1`);
    expect(seenAuthorization).toBe(`Basic ${Buffer.from('user:pass', 'utf8').toString('base64')}`);
    socket.write('GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n');
    expect(await readUntil(socket, 'tunnel-ok')).toContain('tunnel-ok');
  });

  it('HTTP 代理请求携带凭据，但凭据不会转发到目标站点', async () => {
    let targetAuthorization: string | undefined;
    const target = http.createServer((req, res) => {
      targetAuthorization = req.headers['proxy-authorization'];
      res.end('proxy-http-ok');
    });
    const targetPort = await listen(target);
    cleanups.push(() => closeServer(target));

    let seenAuthorization: string | undefined;
    let seenPath = '';
    const proxy = http.createServer((req, res) => {
      seenAuthorization = req.headers['proxy-authorization'];
      seenPath = req.url || '';
      const targetHeaders = { ...req.headers };
      delete targetHeaders['proxy-authorization'];
      const forwarded: http.ClientRequest = http.request(
        {
          host: '127.0.0.1',
          port: targetPort,
          method: req.method,
          path: req.url,
          headers: targetHeaders
        },
        (upstreamRes) => {
          res.writeHead(upstreamRes.statusCode || 200, { 'content-type': 'text/plain' });
          upstreamRes.pipe(res);
        }
      );
      forwarded.on('error', () => res.end('proxy-error'));
      forwarded.end();
    });
    const proxyPort = await listen(proxy);
    cleanups.push(() => closeServer(proxy));

    const ctx = createRequestContext({
      method: 'GET',
      url: 'http://example.test/proxied',
      reqHeaders: { host: 'example.test' }
    });
    const response = await requestUpstream(ctx, `http://user:pass@127.0.0.1:${proxyPort}`, {
      responseTimeout: 1500
    });
    expect(response.body.toString()).toBe('proxy-http-ok');
    expect(seenPath).toBe('http://example.test/proxied');
    expect(seenAuthorization).toBe(`Basic ${Buffer.from('user:pass', 'utf8').toString('base64')}`);
    expect(targetAuthorization).toBeUndefined();
  });
});

describe('IPv6 正确性', () => {
  it('splitHostPort 解析方括号 IPv6、裸 IPv6 与普通 host:port', () => {
    expect(splitHostPort('[::1]:8443')).toEqual({ host: '::1', port: 8443 });
    expect(splitHostPort('[::1]')).toEqual({ host: '::1', port: 443 });
    expect(splitHostPort('::1')).toEqual({ host: '::1', port: 443 });
    expect(splitHostPort('2001:db8::1')).toEqual({ host: '2001:db8::1', port: 443 });
    expect(splitHostPort('example.com:8080')).toEqual({ host: 'example.com', port: 8080 });
  });

  it('证书主机归一化与 SAN 同时覆盖 IPv4 / IPv6', async () => {
    expect(normalizeCertHost('[::1]:8443')).toBe('::1');
    expect(normalizeCertHost('::1')).toBe('::1');
    expect(normalizeCertHost('LOCALHOST:443')).toBe('localhost');
    expect(sanAltNamesForHost('::1')).toContainEqual({ type: 7, ip: '::1' });
    expect(sanAltNamesForHost('127.0.0.1')).toContainEqual({ type: 7, ip: '127.0.0.1' });
    expect(sanAltNamesForHost('example.com').some((name) => name.type === 7)).toBe(false);

    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'jproxy-ca-ipv6-'));
    cleanups.push(() => fs.rm(dir, { recursive: true, force: true }));
    const manager = new CertificateManager(await ensureCA(dir));
    const parsed = forge.pki.certificateFromPem(manager.sign('[::1]:443').cert);
    const extension = parsed.getExtension('subjectAltName') as { altNames: Array<{ type: number; ip?: string }> };
    expect(extension.altNames.some((name) => name.type === 7 && name.ip === '::1')).toBe(true);
  });

  it('SOCKS5 地址编码可为 IPv6 端点生成 ATYP=0x04 回复', () => {
    const reply = encodeSocks5Endpoint('::1', 443);
    expect(reply.subarray(0, 3)).toEqual(Buffer.from([0x05, 0x00, 0x00]));
    expect(reply[3]).toBe(0x04);
    expect(reply.subarray(4, 20)).toEqual(Buffer.from('00000000000000000000000000000001', 'hex'));
    expect(reply.readUInt16BE(20)).toBe(443);

    const mapped = encodeSocks5Endpoint('::ffff:127.0.0.1', 80);
    expect(mapped[3]).toBe(0x04);
    expect(mapped.subarray(16, 20)).toEqual(Buffer.from('7f000001', 'hex'));
    expect(encodeSocks5Endpoint('127.0.0.1', 80)[3]).toBe(0x01);
    expect(encodeSocks5Endpoint('example.com', 80)[3]).toBe(0x03);
  });

  it('支持本机 IPv6 loopback 时，正向代理可 CONNECT [::1] 目标', async () => {
    const target = http.createServer((_req, res) => res.end('ipv6-tunnel-ok'));
    let targetPort: number;
    try {
      targetPort = await listen(target, '::1');
    } catch {
      // 环境未启用 IPv6 loopback；上面的解析与编码单测已覆盖核心逻辑
      return;
    }
    cleanups.push(() => closeServer(target));
    const proxy = await startForwardProxy({ port: 0, host: '::1', mitm: false });
    cleanups.push(() => proxy.close());

    const socket = await connect(proxy.listeningPort, '::1');
    socket.write(`CONNECT [::1]:${targetPort} HTTP/1.1\r\nHost: [::1]:${targetPort}\r\n\r\n`);
    expect(await readUntil(socket, '\r\n\r\n')).toContain('200 Connection Established');
    socket.write('GET / HTTP/1.1\r\nHost: [::1]\r\nConnection: close\r\n\r\n');
    expect(await readUntil(socket, 'ipv6-tunnel-ok')).toContain('ipv6-tunnel-ok');
  });
});
