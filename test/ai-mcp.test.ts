import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { JProxyApiClient, JProxyApiError } from '../src/ai/client';
import { API_DOCS_MARKDOWN, MCP_PROTOCOL_VERSION, createMcpHandler } from '../src/ai/mcp';

const TOKEN = 'test-manage-token';
const items = [
  {
    id: 'cap-1', startedAt: 1000, method: 'POST', url: 'https://a.com/api?token=abc&os=win', host: 'a.com',
    path: '/api?token=abc&os=win', isHttps: true, statusCode: 200, httpVersion: '2.0',
    timing: { duration: 120 }, matchedRules: ['a.com  resHeaders://{"x":"1"}'],
    reqBodySize: 50, resBodySize: 200, mimeType: 'application/json'
  },
  {
    id: 'cap-2', startedAt: 1200, method: 'GET', url: 'http://b.com/a.png', host: 'b.com',
    path: '/a.png', isHttps: false, statusCode: 404, httpVersion: '1.1',
    timing: { duration: 40 }, matchedRules: [], reqBodySize: 0, resBodySize: 300, mimeType: 'image/png'
  }
];

const detail = {
  id: 'cap-1', url: 'https://a.com/api?token=abc&os=win', reqHeaders: { cookie: 'sid=1', accept: '*/*' },
  resHeaders: { 'content-type': 'application/json' },
  reqBody: '{"login_id":"u1","scene":1}', resBody: '{"token":"xyz","ok":true}'
};

const har = {
  log: {
    version: '1.2',
    creator: { name: 'jproxy', version: '0.1.16' },
    entries: [{
      request: {
        url: 'https://a.com/api?token=abc&os=win',
        headers: [{ name: 'cookie', value: 'sid=1' }],
        queryString: [{ name: 'token', value: 'abc' }, { name: 'os', value: 'win' }],
        postData: { mimeType: 'application/json', text: '{"login_id":"u1"}' }
      },
      response: { headers: [], content: { mimeType: 'application/json', text: '{"uid":"u1"}' } }
    }]
  }
};

let server: http.Server;
let port = 0;
let savedRules = '';
let mcp: ReturnType<typeof createMcpHandler>;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://localhost');
    const pathname = url.pathname;
    const send = (status: number, data: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(data));
    };
    if (pathname !== '/api/status' && req.headers['x-jproxy-token'] !== TOKEN) {
      return send(403, { message: 'invalid management token' });
    }
    if (pathname === '/api/status') return send(200, { product: 'jproxy', captures: items.length, mitm: true });
    if (pathname === '/api/captures') return send(200, { total: items.length, items });
    if (pathname === '/api/captures/cap-1') return send(200, detail);
    if (pathname === '/api/captures/pause') return send(200, { ok: true, paused: true });
    if (pathname === '/api/export') return send(200, har);
    if (pathname === '/api/rules') {
      if (req.method === 'PUT') {
        let body = '';
        req.on('data', (chunk) => { body += chunk; });
        req.on('end', () => {
          savedRules = JSON.parse(body).raw;
          send(200, { ok: true, validation: { ok: true } });
        });
        return;
      }
      return send(200, { raw: savedRules || 'a.com  resHeaders://{"x":"1"}', values: {}, rules: [], validation: { ok: true } });
    }
    if (pathname === '/api/rules/validate') return send(200, { ok: true, issues: [] });
    if (pathname === '/api/rules/test') return send(200, { matched: true });
    if (pathname === '/api/operators') return send(200, { builtin: [], custom: [] });
    if (pathname === '/api/plugins') return send(200, []);
    if (pathname === '/api/ca') return send(200, { trusted: false, path: '/tmp/ca.pem' });
    return send(404, { message: 'not found' });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as { port: number }).port;
  mcp = createMcpHandler({ client: new JProxyApiClient({ port, token: TOKEN }) });
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe('JProxyApiClient', () => {
  it('discovers instance via injected reader and sends token header', async () => {
    const client = new JProxyApiClient({
      port,
      token: TOKEN,
      discover: async () => ({ pid: 1, port, owner: 'cli', startedAt: 1, manageToken: TOKEN })
    });
    expect((await client.resolve()).port).toBe(port);
    expect(await client.getStatus()).toMatchObject({ product: 'jproxy', captures: 2 });
    const { items: list } = await client.getCaptures({ limit: 10 });
    expect(list).toHaveLength(2);
    expect(await client.testPattern('a.com', 'https://a.com/api')).toEqual({ matched: true });
  });

  it('reports missing instance clearly', async () => {
    const client = new JProxyApiClient({ discover: async () => undefined });
    await expect(client.resolve()).rejects.toThrow(JProxyApiError);
  });

  it('rediscovers the instance after a restart on a different port', async () => {
    const dead = http.createServer();
    await new Promise<void>((resolve) => dead.listen(0, '127.0.0.1', resolve));
    const deadPort = (dead.address() as { port: number }).port;
    await new Promise<void>((resolve) => dead.close(() => resolve()));
    let discoverCount = 0;
    const client = new JProxyApiClient({
      discover: async () => {
        discoverCount += 1;
        return { pid: 1, port: discoverCount === 1 ? deadPort : port, owner: 'cli', startedAt: 1, manageToken: TOKEN };
      }
    });
    expect(await client.getStatus()).toMatchObject({ product: 'jproxy' });
    expect(discoverCount).toBe(2);
  });

  it('redacts HAR export on demand', async () => {
    const client = new JProxyApiClient({ port, token: TOKEN });
    const raw = await client.exportHar();
    expect(raw).toContain('abc');
    const redacted = JSON.parse(await client.exportHar({ redact: true })) as typeof har;
    expect(JSON.stringify(redacted)).not.toContain('abc');
    expect(JSON.stringify(redacted)).not.toContain('sid=1');
    expect(JSON.stringify(redacted)).not.toContain('u1');
  });

  it('analyzes captures through the client', async () => {
    const { analysis, markdown } = await new JProxyApiClient({ port, token: TOKEN }).analyze();
    expect(analysis.total).toBe(2);
    expect(analysis.security.insecureHttpCount).toBe(1);
    expect(markdown).toContain('# jProxy 抓包分析');
    expect(markdown).not.toContain('abc');
  });
});

describe('MCP handler', () => {
  it('handles initialize, tools/list, resources/list and prompts', async () => {
    const init = await mcp.handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } });
    expect(init).toMatchObject({ jsonrpc: '2.0', id: 1, result: { serverInfo: { name: 'jproxy' } } });
    const listed = await mcp.handle({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) as { result: { tools: unknown[] } };
    expect(listed.result.tools.length).toBe(mcp.tools.length);
    expect(mcp.tools.map((t) => t.name)).toContain('jproxy_analyze');
    expect(mcp.resources.map((r) => r.uri)).toContain('jproxy://api-docs');
    expect(API_DOCS_MARKDOWN).toContain('/api/export');
    const prompt = await mcp.handle({ jsonrpc: '2.0', id: 3, method: 'prompts/get', params: { name: 'analyze-traffic' } });
    expect(JSON.stringify(prompt)).toContain('jproxy_analyze');
    expect(await mcp.handle({ jsonrpc: '2.0', method: 'notifications/initialized' })).toBeNull();
    expect(await mcp.handle({ jsonrpc: '2.0', id: 4, method: 'unknown/method' }))
      .toMatchObject({ error: { code: -32601 } });
  });

  it('returns redacted capture detail and truncates large bodies', async () => {
    const res = await mcp.handle({
      jsonrpc: '2.0', id: 5, method: 'tools/call',
      params: { name: 'jproxy_capture_detail', arguments: { id: 'cap-1', maxBodyChars: 20 } }
    }) as { result: { content: Array<{ text: string }> } };
    const text = res.result.content[0].text;
    expect(text).not.toContain('abc');
    expect(text).not.toContain('sid=1');
    expect(text).toContain('[TRUNCATED');
  });

  it('guards destructive tools with confirm=true', async () => {
    const withoutConfirm = await mcp.handle({
      jsonrpc: '2.0', id: 6, method: 'tools/call',
      params: { name: 'jproxy_clear_captures', arguments: {} }
    }) as { result: { isError: boolean } };
    expect(withoutConfirm.result.isError).toBe(true);
    const updated = await mcp.handle({
      jsonrpc: '2.0', id: 7, method: 'tools/call',
      params: { name: 'jproxy_rules_update', arguments: { raw: 'b.com  statusCode://200', confirm: true } }
    }) as { result: { content: Array<{ text: string }> } };
    expect(savedRules).toBe('b.com  statusCode://200');
    expect(updated.result.content[0].text).toContain('"ok": true');
  });

  it('exports a redacted HAR file to disk and reads resources', async () => {
    const outputPath = path.join(os.tmpdir(), `jproxy-mcp-test-${Date.now()}.har`);
    const res = await mcp.handle({
      jsonrpc: '2.0', id: 8, method: 'tools/call',
      params: { name: 'jproxy_export_har', arguments: { outputPath } }
    }) as { result: { content: Array<{ text: string }> } };
    const meta = JSON.parse(res.result.content[0].text) as { path: string; entries: number; redacted: boolean };
    expect(meta).toMatchObject({ path: outputPath, entries: 1, redacted: true });
    const content = await fs.readFile(outputPath, 'utf8');
    expect(content).not.toContain('abc');
    await fs.unlink(outputPath);

    const docs = await mcp.handle({ jsonrpc: '2.0', id: 9, method: 'resources/read', params: { uri: 'jproxy://api-docs' } }) as {
      result: { contents: Array<{ text: string }> }
    };
    expect(docs.result.contents[0].text).toContain('/api/captures');
  });
});

describe('MCP hardening regressions', () => {
  it('returns the supported protocol version regardless of client request', async () => {
    const res = await mcp.handle({ jsonrpc: '2.0', id: 20, method: 'initialize', params: { protocolVersion: '2099-01-01' } });
    expect(res).toMatchObject({ result: { protocolVersion: MCP_PROTOCOL_VERSION } });
  });

  it('rejects HAR export paths outside the temp directory', async () => {
    const outside = path.resolve(os.tmpdir(), '..', 'escaped.har');
    const res = await mcp.handle({
      jsonrpc: '2.0', id: 21, method: 'tools/call',
      params: { name: 'jproxy_export_har', arguments: { outputPath: outside } }
    });
    expect(res).toMatchObject({ result: { isError: true } });
    expect(JSON.stringify(res)).toContain('outputPath 必须位于系统临时目录内');
  });

  it('redacts upstreamUrl and escapes Markdown cells in capture listings', async () => {
    const stubHandler = createMcpHandler({
      client: {
        getCaptures: async () => ({ total: 1, items: [{
          id: 'x', method: 'GET|POST', url: 'https://a.com/?token=abc',
          upstreamUrl: 'https://b.com/?skey=xyz', host: 'a|b.com', path: '/p?ticket=t1',
          timing: { duration: 10 }, matchedRules: ['a|b']
        }] })
      } as unknown as JProxyApiClient
    });
    const json = await stubHandler.handle({
      jsonrpc: '2.0', id: 22, method: 'tools/call', params: { name: 'jproxy_captures' }
    }) as { result: { content: Array<{ text: string }> } };
    expect(json.result.content[0].text).not.toContain('abc');
    expect(json.result.content[0].text).not.toContain('xyz');
    expect(json.result.content[0].text).not.toContain('t1');
    const md = await stubHandler.handle({
      jsonrpc: '2.0', id: 23, method: 'tools/call', params: { name: 'jproxy_captures', arguments: { format: 'markdown' } }
    }) as { result: { content: Array<{ text: string }> } };
    expect(md.result.content[0].text).toContain('a\\|b.com');
    const resource = await stubHandler.handle({
      jsonrpc: '2.0', id: 24, method: 'resources/read', params: { uri: 'jproxy://captures' }
    }) as { result: { contents: Array<{ text: string }> } };
    expect(resource.result.contents[0].text).not.toContain('abc');
    expect(resource.result.contents[0].text).not.toContain('xyz');
  });
});
