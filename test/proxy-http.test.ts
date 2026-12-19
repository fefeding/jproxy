import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ForwardProxy, startForwardProxy } from '../src/index';
import type { RequestContext } from '../src/index';

interface TestResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

function requestThroughProxy(proxyPort: number, targetPort: number, path = '/'): Promise<TestResponse> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: proxyPort,
        method: 'GET',
        path: `http://127.0.0.1:${targetPort}${path}`,
        headers: { host: `127.0.0.1:${targetPort}` }
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () =>
          resolve({
            status: res.statusCode || 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8')
          })
        );
      }
    );
    req.on('error', reject);
    req.end();
  });
}

describe('正向代理（HTTP）', () => {
  let target: http.Server;
  let proxy: ForwardProxy | undefined;
  let targetPort = 0;
  const captures: RequestContext[] = [];

  beforeEach(async () => {
    captures.length = 0;
    target = http.createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'x-source': 'target' });
      res.end(`target:${req.url}`);
    });
    await new Promise<void>((resolve) => target.listen(0, '127.0.0.1', resolve));
    targetPort = (target.address() as AddressInfo).port;
  });

  afterEach(async () => {
    await proxy?.close();
    await new Promise<void>((resolve) => target.close(() => resolve()));
  });

  it('透传请求并提供抓包记录', async () => {
    proxy = await startForwardProxy({
      port: 0,
      mitm: false,
      onCapture: (ctx) => captures.push(ctx)
    });
    const result = await requestThroughProxy(proxy.listeningPort, targetPort, '/hello');
    expect(result.body).toBe('target:/hello');
    expect(result.headers['x-source']).toBe('target');
    expect(captures).toHaveLength(1);
    expect(captures[0].url).toContain('/hello');
    expect(captures[0].timing.duration).toBeGreaterThanOrEqual(0);
  });

  it('应用 resHeaders / resBody / statusCode 规则', async () => {
    proxy = await startForwardProxy({
      port: 0,
      mitm: false,
      rules: `127.0.0.1  resBody://mocked  resHeaders://{"x-rule":"yes"}  statusCode://201`
    });
    const result = await requestThroughProxy(proxy.listeningPort, targetPort);
    expect(result.status).toBe(201);
    expect(result.body).toBe('mocked');
    expect(result.headers['x-rule']).toBe('yes');
  });

  it('204 / 304 响应不写 content-length', async () => {
    proxy = await startForwardProxy({ port: 0, mitm: false, rules: '127.0.0.1  statusCode://204' });
    const noContent = await requestThroughProxy(proxy.listeningPort, targetPort);
    expect(noContent.status).toBe(204);
    expect(noContent.headers['content-length']).toBeUndefined();

    await proxy.close();
    proxy = await startForwardProxy({ port: 0, mitm: false, rules: '127.0.0.1  statusCode://304' });
    const notModified = await requestThroughProxy(proxy.listeningPort, targetPort);
    expect(notModified.status).toBe(304);
    expect(notModified.headers['content-length']).toBeUndefined();
  });

  it('redirect 规则直接返回，不访问上游', async () => {
    proxy = await startForwardProxy({
      port: 0,
      mitm: false,
      rules: '127.0.0.1  redirect://https://example.com/other'
    });
    const result = await requestThroughProxy(proxy.listeningPort, targetPort);
    expect(result.status).toBe(302);
    expect(result.headers.location).toBe('https://example.com/other');
  });
});
