import http from 'node:http';
import type { IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CaptureStore, ForwardProxy, ManageServer, RuleEngine, toHar, validateRules, testPattern, extractValueRefs, isManagementCapture } from '../src/index';
import { isLoopbackAddress, isManageRequest } from '../src/cli';
import { getVersion } from '../src/core/har';
import type { RequestContext } from '../src/types';

/** 以正向代理方式发请求：连到 proxyPort，请求行使用绝对 URL。 */
function requestViaProxy(
  proxyPort: number,
  absoluteUrl: string,
  headers: Record<string, string> = {}
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port: proxyPort,
      method: 'GET',
      path: absoluteUrl,
      headers
    });
    req.on('response', (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode || 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end();
  });
}

function fakeCapture(id: string, overrides: Partial<RequestContext> = {}): RequestContext {
  return {
    id,
    startedAt: 1700000000000,
    endedAt: 1700000000012,
    method: 'GET',
    url: 'https://example.com/api/users?id=1',
    host: 'example.com',
    path: '/api/users',
    isHttps: true,
    isWebSocket: false,
    httpVersion: '1.1',
    statusCode: 404,
    statusMessage: 'Not Found',
    remoteIp: '93.184.216.34',
    clientPort: 54321,
    targetIp: '93.184.216.35',
    targetPort: 443,
    timing: { dns: 1, connect: 2, firstByte: 3, duration: 12 },
    reqHeaders: { host: 'example.com' },
    resHeaders: { 'content-type': 'application/json' },
    reqBody: Buffer.from(''),
    resBody: Buffer.from('{"ok":false}'),
    matchedRules: [
      {
        id: 'r1',
        line: 1,
        raw: 'example.com/api/*  statusCode://404',
        pattern: 'example.com/api/*',
        operators: [{ name: 'statusCode', value: '404', raw: 'statusCode://404' }]
      }
    ],
    ...overrides
  } as RequestContext;
}

describe('validateRules', () => {
  it('合法规则返回 ok 且无问题', () => {
    const result = validateRules('example.com/x  statusCode://201\n```mock\nhello\n```');
    expect(result.ok).toBe(true);
    expect(result.issues).toEqual([]);
    expect(result.ruleCount).toBe(1);
    expect(result.valueNames).toEqual(['mock']);
  });

  it('报告未知操作符、缺少操作符、非法正则、未闭合值块', () => {
    const raw = [
      'a.com  nope://1', // 未知操作符
      'b.com', // 只有模式
      '/[/  log://x', // 非法正则
      'c.com  resBody://{missing}', // 未定义值块
      '```open', // 未闭合
      'value'
    ].join('\n');
    const result = validateRules(raw);
    expect(result.ok).toBe(false);
    const messages = result.issues.map((issue) => issue.message).join('\n');
    expect(messages).toContain('未知操作符「nope」');
    expect(messages).toContain('没有操作符');
    expect(messages).toContain('正则无效');
    expect(messages).toContain('「missing」未定义');
    expect(messages).toContain('没有闭合');
    expect(result.issues.map((i) => i.line)).toEqual(expect.arrayContaining([1, 3]));
    // 未定义值块是 warning，不影响 ok 以外的错误计数
    expect(result.issues.find((i) => i.message.includes('missing'))?.severity).toBe('warning');
  });

  it('接受自定义操作符列表', () => {
    expect(validateRules('a.com  mine://1').ok).toBe(false);
    expect(validateRules('a.com  mine://1', ['mine']).ok).toBe(true);
  });

  it('重复值块给出警告，禁用行不校验操作符缺失', () => {
    const result = validateRules('```a\n1\n```\n```a\n2\n```\n!x.com');
    expect(result.ok).toBe(true);
    expect(result.issues).toHaveLength(1);
    expect(result.issues[0].message).toContain('重复定义');
  });

  it('extractValueRefs 排除 {{ }} 转义，且不把 JSON 对象当引用', () => {
    expect(extractValueRefs('{a} {{b}} {c}')).toEqual(['a', 'c']);
    expect(extractValueRefs('{"x-mock":"true"}')).toEqual([]);
    expect(extractValueRefs('{"a":1} {mock}')).toEqual(['mock']);
  });

  it('testPattern 支持通配 / 正则 / 路径 / 全部', () => {
    expect(testPattern('*.example.com/api/*', 'https://a.example.com/api/v1')).toBe(true);
    expect(testPattern('*.example.com/api/*', 'https://a.example.com/other')).toBe(false);
    expect(testPattern('/\\/api\\/v\\d+/', 'https://x.com/api/v2')).toBe(true);
    expect(testPattern('/api/*', 'https://x.com/api/v2')).toBe(true);
    expect(testPattern('*', 'https://anything')).toBe(true);
  });
});

describe('toHar', () => {
  it('生成 HAR 1.2 结构', () => {
    const har = JSON.parse(toHar([fakeCapture('c1')]));
    expect(har.log.version).toBe('1.2');
    expect(har.log.entries).toHaveLength(1);
    expect(har.log.entries[0].request.method).toBe('GET');
    expect(har.log.entries[0].request.url).toBe('https://example.com/api/users?id=1');
    expect(har.log.entries[0].response.status).toBe(404);
  });
});

describe('ManageServer', () => {
  let server: ManageServer;
  let base: string;
  const engine = new RuleEngine({ raw: 'example.com/api/*  statusCode://404', values: {} });
  const captures = new CaptureStore();
  const saved: Array<{ raw: string; values: Record<string, string> }> = [];

  beforeAll(async () => {
    captures.push(fakeCapture('cap-1'));
    captures.push(fakeCapture('cap-2', {
      url: 'http://other.com/',
      host: 'other.com',
      statusCode: 200,
      isHttps: false,
      matchedRules: []
    }));
    server = await new ManageServer({
      port: 0,
      engine,
      captures,
      onRulesChanged: (raw, values) => {
        saved.push({ raw, values });
      },
      getStatus: () => ({ port: 9981, managePort: 9981, pid: 1, rulesFile: '/tmp/rules.txt' })
    }).listen();
    base = `http://127.0.0.1:${server.listeningPort}`;
  });

  afterAll(async () => {
    await server.close();
  });

  const json = (url: string, init?: RequestInit) => fetch(base + url, init).then((res) => res.json());

  it('GET / 返回内联 bundle 的单文件控制台', async () => {
    const html = await (await fetch(base + '/')).text();
    expect(html.startsWith('<!doctype html>')).toBe(true);
    expect(html).toContain('<div id="root"></div><script>');
    expect(html).toContain('jProxy');
  });

  it('GET /api/status 汇总状态', async () => {
    const status = await json('/api/status');
    expect(status).toMatchObject({ port: 9981, managePort: 9981, rules: 1, captures: 2, rulesFile: '/tmp/rules.txt' });
  });

  it('GET /api/rules 带校验结果；PUT 非法规则返回 422 且不生效', async () => {
    const before = await json('/api/rules');
    expect(before.raw).toBe('example.com/api/*  statusCode://404');
    expect(before.validation.ok).toBe(true);
    expect(before.rules[0]).toMatchObject({ line: 1, raw: 'example.com/api/*  statusCode://404', operators: ['statusCode'] });

    const bad = await fetch(base + '/api/rules', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ raw: 'a.com  nope://1', values: {} })
    });
    expect(bad.status).toBe(422);
    expect((await bad.json()).validation.ok).toBe(false);
    expect(engine.getRuleSet().raw).toBe('example.com/api/*  statusCode://404');
    expect(saved).toHaveLength(0);
  });

  it('PUT 合法规则生效并回调 onRulesChanged', async () => {
    const ok = await fetch(base + '/api/rules', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ raw: 'example.com/x  statusCode://201', values: { a: 'b' } })
    });
    expect(ok.status).toBe(200);
    expect((await ok.json()).ok).toBe(true);
    expect(engine.getRuleSet().rules).toHaveLength(1);
    expect(engine.getRuleSet().values.a).toBe('b');
    expect(saved).toEqual([{ raw: 'example.com/x  statusCode://201', values: { a: 'b' } }]);
  });

  it('POST /api/rules/validate 与 /api/rules/test', async () => {
    const invalid = await json('/api/rules/validate', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ raw: 'a.com  nope://1' })
    });
    expect(invalid.ok).toBe(false);

    const withValues = await json('/api/rules/validate', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ raw: 'a.com  resCookies://{test1}', values: { test1: '{"token":"abc"}' } })
    });
    expect(withValues.ok).toBe(true);
    expect(withValues.issues).toEqual([]);

    const hit = await json('/api/rules/test', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pattern: 'example.com/x', url: 'https://example.com/x?y=1' })
    });
    expect(hit.matched).toBe(true);
  });

  it('GET /api/operators、/api/plugins 与 /api/plugins/status', async () => {
    const ops = await json('/api/operators');
    expect(ops.builtin.length).toBeGreaterThanOrEqual(19);
    expect(Array.isArray(ops.custom)).toBe(true);
    expect(Array.isArray(await json('/api/plugins'))).toBe(true);
    const status = await json('/api/plugins/status');
    expect(typeof status.dir).toBe('string');
    expect(Array.isArray(status.errors)).toBe(true);
    expect(typeof status.auto).toBe('boolean');
  });

  it('POST /api/plugins/reload 在隔离环境下重新加载插件', async () => {
    const savedHome = process.env.JPROXY_HOME;
    const savedPluginsEnv = process.env.JPROXY_PLUGINS_DIR;
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'jproxy-manage-plugin-'));
    process.env.JPROXY_HOME = dir;
    delete process.env.JPROXY_PLUGINS_DIR;
    try {
      const result = await json('/api/plugins/reload', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      expect(Array.isArray(result.plugins)).toBe(true);
      expect(result.dir).toContain('plugins');
      expect(Array.isArray(result.errors)).toBe(true);
    } finally {
      if (savedHome === undefined) delete process.env.JPROXY_HOME;
      else process.env.JPROXY_HOME = savedHome;
      if (savedPluginsEnv === undefined) delete process.env.JPROXY_PLUGINS_DIR;
      else process.env.JPROXY_PLUGINS_DIR = savedPluginsEnv;
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });

  it('GET /api/captures 返回轻量摘要并支持过滤', async () => {
    const all = await json('/api/captures');
    expect(all.total).toBe(2);
    expect(all.items[0]).not.toHaveProperty('reqBody');
    expect(all.items.find((item: { id: string }) => item.id === 'cap-1').matchedRules[0]).toBe('example.com/api/*  statusCode://404');
    expect(all.items.find((item: { id: string }) => item.id === 'cap-1')).toMatchObject({
      remoteIp: '93.184.216.34',
      clientPort: 54321,
      targetIp: '93.184.216.35',
      targetPort: 443,
      httpVersion: '1.1'
    });
    const filtered = await json('/api/captures?q=other.com');
    expect(filtered.total).toBe(2);
    expect(filtered.items).toHaveLength(1);
    expect(filtered.items[0].host).toBe('other.com');

    const ruleRaw = encodeURIComponent('example.com/api/*  statusCode://404');
    const byRule = await json(`/api/captures?rule=${ruleRaw}`);
    expect(byRule.items).toHaveLength(1);
    expect(byRule.items[0].id).toBe('cap-1');
    const withBoth = await json(`/api/captures?q=example.com&rule=${ruleRaw}`);
    expect(withBoth.items).toHaveLength(1);
    const noMatch = await json(`/api/captures?rule=${encodeURIComponent('none.com  statusCode://200')}`);
    expect(noMatch.items).toHaveLength(0);
  });

  it('GET /api/export?ids= 按选中顺序导出', async () => {
    const har = await (await fetch(base + '/api/export?ids=cap-2,cap-1,missing')).json();
    expect(har.log.entries.map((entry: { request: { url: string } }) => entry.request.url)).toEqual([
      'http://other.com/',
      'https://example.com/api/users?id=1'
    ]);
  });

  it('GET /api/captures/:id 详情、404、删除', async () => {
    const detail = await json('/api/captures/cap-1');
    expect(detail.statusCode).toBe(404);
    expect(detail.resBody).toBe('{"ok":false}');
    expect(detail.matchedRules[0].operators).toEqual(['statusCode']);

    expect((await fetch(base + '/api/captures/nope')).status).toBe(404);

    const removed = await json('/api/captures/cap-2', { method: 'DELETE' });
    expect(removed.ok).toBe(true);
    expect(captures.size).toBe(1);
  });

  it('GET /api/export 下载 HAR', async () => {
    const res = await fetch(base + '/api/export');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-disposition')).toContain('.har');
    const har = await res.json();
    expect(har.log.version).toBe('1.2');
    expect(har.log.entries).toHaveLength(1);

    const matched = await (
      await fetch(base + `/api/export?rule=${encodeURIComponent('example.com/api/*  statusCode://404')}`)
    ).json();
    expect(matched.log.entries).toHaveLength(1);
    const unmatched = await (await fetch(base + `/api/export?rule=${encodeURIComponent('none.com')}`)).json();
    expect(unmatched.log.entries).toHaveLength(0);
  });

  it('POST /api/system-proxy 未提供 action 时返回 501', async () => {
    const res = await fetch(base + '/api/system-proxy', { method: 'POST', body: JSON.stringify({ address: '127.0.0.1:9981' }) });
    expect(res.status).toBe(501);
  });

  it('未知路径返回 404', async () => {
    expect((await fetch(base + '/api/unknown')).status).toBe(404);
  });
});

describe('CaptureStore', () => {
  it('按命中规则原文精确过滤', () => {
    const store = new CaptureStore();
    store.push(fakeCapture('a'));
    store.push(fakeCapture('b', { url: 'http://other.com/', host: 'other.com', matchedRules: [] }));
    expect(store.filter('', 10, 'example.com/api/*  statusCode://404').map((ctx) => ctx.id)).toEqual(['a']);
    expect(store.filter('', 10, 'example.com').map((ctx) => ctx.id)).toEqual([]);
    expect(store.filter('other.com', 10, 'example.com/api/*  statusCode://404').map((ctx) => ctx.id)).toEqual([]);
    expect(store.pick(['b', 'missing', 'a']).map((ctx) => ctx.id)).toEqual(['b', 'a']);
  });

  it('按容量淘汰并保持索引一致', () => {
    const store = new CaptureStore(2);
    store.push(fakeCapture('a'));
    store.push(fakeCapture('b'));
    store.push(fakeCapture('c'));
    expect(store.size).toBe(2);
    expect(store.get('a')).toBeUndefined();
    expect(store.get('c')).toBeDefined();
    expect(store.remove('b')).toBe(true);
    expect(store.remove('b')).toBe(false);
    expect(store.size).toBe(1);
    store.clear();
    expect(store.size).toBe(0);
  });
});

describe('共享监听路由', () => {
  const requestWithUrl = (url: string, host = 'localhost') => ({ url, headers: { host } }) as IncomingMessage;

  it('只把 origin-form 的固定路径交给管理端', () => {
    expect(isManageRequest(requestWithUrl('/'))).toBe(true);
    expect(isManageRequest(requestWithUrl('/index.html'))).toBe(true);
    expect(isManageRequest(requestWithUrl('/api/status?verbose=1'))).toBe(true);
    expect(isManageRequest(requestWithUrl('/api/rules/validate'))).toBe(true);
    expect(isManageRequest(requestWithUrl('http://example.com/api/status'))).toBe(false);
    expect(isManageRequest(requestWithUrl('https://example.com/api/status'))).toBe(false);
    expect(isManageRequest(requestWithUrl('/target'))).toBe(false);
  });

  it('指向管理站点端口的 favicon 等资源不再回环到代理', () => {
    expect(isManageRequest(requestWithUrl('/favicon.ico', '127.0.0.1:9981'), 9981)).toBe(true);
    expect(isManageRequest(requestWithUrl('/favicon.ico', 'localhost:9981'), 9981)).toBe(true);
    expect(isManageRequest(requestWithUrl('http://127.0.0.1:9981/favicon.ico'), 9981)).toBe(true);
    expect(isManageRequest(requestWithUrl('http://127.0.0.1:9981/favicon.ico'), 19981)).toBe(false);
    expect(isManageRequest(requestWithUrl('http://example.com:9981/favicon.ico'), 9981)).toBe(false);
    expect(isManagementCapture(fakeCapture('self', {
      host: '127.0.0.1:9981',
      url: 'http://127.0.0.1:9981/favicon.ico'
    }), 9981)).toBe(true);
    expect(isManagementCapture(fakeCapture('target'), 9981)).toBe(false);
  });

  it('管理端来源只认本机地址', () => {
    expect(isLoopbackAddress('127.0.0.1')).toBe(true);
    expect(isLoopbackAddress('::ffff:127.0.0.1')).toBe(true);
    expect(isLoopbackAddress('::1')).toBe(true);
    expect(isLoopbackAddress('192.168.1.10')).toBe(false);
    expect(isLoopbackAddress(undefined)).toBe(false);
  });
});

describe('共享监听端到端', () => {
  let target: http.Server;
  let shared: http.Server;
  let proxy: ForwardProxy;
  let manage: ManageServer;
  let captures: CaptureStore;
  let sharedPort = 0;
  let lanAddress: string | undefined;

  beforeAll(async () => {
    target = http.createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end(`target:${req.url}`);
    });
    await new Promise<void>((resolve) => target.listen(0, '127.0.0.1', resolve));
    const targetPort = (target.address() as AddressInfo).port;

    captures = new CaptureStore();
    proxy = new ForwardProxy({
      port: 0,
      mitm: false,
      rules: `*  resHeaders://{"x-jproxy":"1"}`,
      onCapture: (ctx) => {
        if (!isManagementCapture(ctx, sharedPort)) captures.push(ctx);
      }
    });
    await proxy.init();
    manage = new ManageServer({
      port: 0,
      engine: proxy.engine,
      captures,
      getStatus: () => ({ port: sharedPort, managePort: sharedPort })
    });

    shared = http.createServer();
    proxy.attach(
      shared,
      (req, res) => {
        if (!isLoopbackAddress(req.socket.remoteAddress)) {
          req.resume();
          res.writeHead(403, { connection: 'close' });
          res.end('loopback-only');
          return;
        }
        void manage.handle(req, res);
      },
      (req) => isManageRequest(req, sharedPort)
    );
    await new Promise<void>((resolve) => shared.listen(0, '0.0.0.0', resolve));
    sharedPort = (shared.address() as AddressInfo).port;
    proxy.setListeningPort(sharedPort);
    manage.setListeningPort(sharedPort);

    lanAddress = Object.values(os.networkInterfaces())
      .flat()
      .find((iface) => iface && iface.family === 'IPv4' && !iface.internal)?.address;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => shared.close(() => resolve()));
    await manage.close();
    await proxy.close();
    await new Promise<void>((resolve) => target.close(() => resolve()));
  });

  it('同一端口同时提供控制台页面与状态 API', async () => {
    const page = await fetch(`http://127.0.0.1:${sharedPort}/`);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('jProxy');
    const status = await (await fetch(`http://127.0.0.1:${sharedPort}/api/status`)).json();
    expect(status).toMatchObject({ port: sharedPort, managePort: sharedPort, version: getVersion() });
  });

  it('访问管理站点自身的请求不进入抓包列表', async () => {
    const before = captures.size;
    const favicon = await fetch(`http://127.0.0.1:${sharedPort}/favicon.ico`);
    expect(favicon.status).toBe(200);
    expect(favicon.headers.get('content-type')).toContain('image/svg+xml');
    expect(await favicon.text()).toContain('<svg');

    const api = await requestViaProxy(sharedPort, `http://127.0.0.1:${sharedPort}/api/status`);
    expect(api.status).toBe(200);
    expect(JSON.parse(api.body)).toMatchObject({ port: sharedPort, managePort: sharedPort });
    expect(captures.size).toBe(before);
  });

  it('绝对 URL 的代理请求（含 /api 路径）不会被管理端截获', async () => {
    const targetPort = (target.address() as AddressInfo).port;
    const res = await requestViaProxy(sharedPort, `http://127.0.0.1:${targetPort}/api/status`);
    expect(res.status).toBe(200);
    expect(res.headers['x-jproxy']).toBe('1');
    expect(res.body).toBe('target:/api/status');
  });

  it('不开放通配 CORS，且拒绝跨站 Origin 的管理端写请求', async () => {
    const status = await fetch(`http://127.0.0.1:${sharedPort}/api/status`);
    expect(status.headers.get('access-control-allow-origin')).toBeNull();

    const url = `http://127.0.0.1:${sharedPort}/api/captures/pause`;
    const denied = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'http://evil.example' },
      body: JSON.stringify({ paused: true })
    });
    expect(denied.status).toBe(403);
    expect(captures.isPaused).toBe(false);

    const sameOrigin = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: `http://127.0.0.1:${sharedPort}` },
      body: JSON.stringify({ paused: true })
    });
    expect(sameOrigin.status).toBe(200);
    expect(captures.isPaused).toBe(true);
    await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ paused: false })
    });
    expect(captures.isPaused).toBe(false);
  });

  it('OPTIONS /api/* 与其他方法一样受 loopback 限制', async () => {
    if (!lanAddress) return;
    const res = await fetch(`http://${lanAddress}:${sharedPort}/api/rules`, { method: 'OPTIONS' });
    expect(res.status).toBe(403);
    expect(res.headers.get('connection')).toBe('close');
  });

  it('局域网来源访问管理端返回 403，代理转发不受影响', async () => {
    if (!lanAddress) return;
    const denied = await fetch(`http://${lanAddress}:${sharedPort}/api/status`);
    expect(denied.status).toBe(403);
    expect(await denied.text()).toContain('loopback-only');

    const targetPort = (target.address() as AddressInfo).port;
    const res = await requestViaProxy(sharedPort, `http://127.0.0.1:${targetPort}/probe`);
    expect(res.status).toBe(200);
    expect(res.body).toBe('target:/probe');
  });
});
