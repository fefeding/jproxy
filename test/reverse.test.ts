import http from 'node:http';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { WebSocket, WebSocketServer } from 'ws';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { startForwardProxy, startReverseProxy } from '../src/index';
import type { RequestContext } from '../src/index';

function get(port: number, path: string): Promise<{ body: string; status: number }> {
  return new Promise((resolve, reject) => {
    http
      .get({ host: '127.0.0.1', port, path }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => resolve({ body: Buffer.concat(chunks).toString('utf8'), status: res.statusCode || 0 }));
      })
      .on('error', reject);
  });
}

describe('反向代理', () => {
  let backend: http.Server;
  let seenUrl = '';
  const captures: RequestContext[] = [];

  beforeEach(async () => {
    captures.length = 0;
    backend = http.createServer((req, res) => {
      seenUrl = req.url || '';
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end(`backend:${req.url}`);
    });
    await new Promise<void>((resolve) => backend.listen(0, '127.0.0.1', resolve));
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => backend.close(() => resolve()));
  });

  it('按路径前缀转发并复用规则改写响应', async () => {
    const backendPort = (backend.address() as AddressInfo).port;
    const proxy = await startReverseProxy({
      port: 0,
      routes: [{ path: '/api', target: `http://127.0.0.1:${backendPort}/v1` }],
      rules: '127.0.0.1  resHeaders://{"x-reverse":"yes"}',
      onCapture: (ctx) => captures.push(ctx)
    });
    try {
      const result = await get(proxy.listeningPort, '/api/users?q=1');
      expect(seenUrl).toBe('/v1/users?q=1');
      expect(result.body).toBe('backend:/v1/users?q=1');
      expect(captures).toHaveLength(1);
    } finally {
      await proxy.close();
    }
  });

  it('透传 WebSocket 升级', async () => {
    const wss = new WebSocketServer({ server: backend });
    wss.on('connection', (socket) => {
      socket.on('message', (data) => socket.send(`echo:${data.toString()}`));
    });
    const backendPort = (backend.address() as AddressInfo).port;
    const proxy = await startReverseProxy({
      port: 0,
      routes: [{ path: '/ws', target: `ws://127.0.0.1:${backendPort}` }]
    });
    try {
      const client = new WebSocket(`ws://127.0.0.1:${proxy.listeningPort}/ws`);
      const message = await new Promise<string>((resolve, reject) => {
        client.once('open', () => client.send('ping'));
        client.once('message', (data) => resolve(data.toString()));
        client.once('error', reject);
      });
      expect(message).toBe('echo:ping');
      client.terminate();
    } finally {
      for (const socket of wss.clients) socket.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await proxy.close();
    }
  });
});

describe('正向代理 CONNECT 隧道', () => {
  it('原始 TCP 流量双向转发', async () => {
    const echo = net.createServer((socket) => {
      socket.on('data', (data) => socket.write(Buffer.from(`echo:${data.toString()}`)));
    });
    await new Promise<void>((resolve) => echo.listen(0, '127.0.0.1', resolve));
    const echoPort = (echo.address() as AddressInfo).port;
    const proxy = await startForwardProxy({ port: 0, mitm: false });
    try {
      const result = await new Promise<string>((resolve, reject) => {
        const socket = net.connect(proxy.listeningPort, '127.0.0.1');
        let phase: 'connect' | 'data' = 'connect';
        let buffer = '';
        socket.on('connect', () =>
          socket.write(`CONNECT 127.0.0.1:${echoPort} HTTP/1.1\r\nHost: 127.0.0.1:${echoPort}\r\n\r\n`)
        );
        socket.on('data', (chunk: Buffer) => {
          buffer += chunk.toString();
          if (phase === 'connect' && buffer.includes('\r\n\r\n')) {
            phase = 'data';
            buffer = '';
            socket.write('ping');
          } else if (phase === 'data') {
            resolve(buffer);
            socket.destroy();
          }
        });
        socket.on('error', reject);
      });
      expect(result).toContain('echo:ping');
    } finally {
      await proxy.close();
      await new Promise<void>((resolve) => echo.close(() => resolve()));
    }
  });
});
