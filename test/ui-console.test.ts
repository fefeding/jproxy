import { afterEach, beforeAll, describe, expect, it } from 'vitest';

/**
 * 控制台纯逻辑测试：沿用 ui-i18n-theme.test.ts 的最小 stub 风格，不引入 jsdom。
 * 被测模块在导入时不访问 document / window，只有存储读写走可替换的 StorageLike。
 */
interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}
const storage = new Map<string, string>();

beforeAll(() => {
  const g = globalThis as { localStorage: StorageLike };
  g.localStorage = {
    getItem: (key) => storage.get(key) ?? null,
    setItem: (key, value) => void storage.set(key, String(value))
  };
});

afterEach(() => storage.clear());

type Store = typeof import('../src/core/capture-store');
type Filters = typeof import('../src/ui/capture-filter');
type Helpers = typeof import('../src/ui/capture-export');
type CaptureFilterView = import('../src/ui/capture-filter').CaptureFilterView;
let core: Store;
let filters: Filters;
let helpers: Helpers;

beforeAll(async () => {
  core = await import('../src/core/capture-store');
  filters = await import('../src/ui/capture-filter');
  helpers = await import('../src/ui/capture-export');
});

const sample = (id: string, overrides: Partial<CaptureFilterView> = {}): CaptureFilterView & { startedAt: number } => ({
  id,
  startedAt: 1700000000000,
  url: 'https://api.example.com/v1/users?id=1',
  method: 'GET',
  host: 'api.example.com',
  path: '/v1/users',
  statusCode: 200,
  mimeType: 'application/json; charset=utf-8',
  timing: { duration: 120 },
  matchedRules: ['api.example.com resBody://{users}'],
  error: undefined,
  ...overrides
});

describe('抓包结构化过滤（纯函数）', () => {
  it('普通关键字保持原有 URL / 方法 / 状态码 / 规则 / 错误匹配', () => {
    const items = [
      sample('url'),
      sample('method', { method: 'POST', url: 'https://other.com/', matchedRules: [], mimeType: 'text/html' }),
      sample('status', { statusCode: 404, url: 'https://other.com/', matchedRules: [], mimeType: 'text/html' }),
      sample('rule', { url: 'https://other.com/' }),
      sample('error', { url: 'https://other.com/', error: 'ECONNRESET', matchedRules: [] })
    ];
    expect(filters.filterCaptureItems(items, 'v1', 10).map((item) => item.id)).toEqual(['url']);
    expect(filters.filterCaptureItems(items, 'post', 10).map((item) => item.id)).toEqual(['method']);
    expect(filters.filterCaptureItems(items, '404', 10).map((item) => item.id)).toEqual(['status']);
    expect(filters.filterCaptureItems(items, 'resBody', 10).map((item) => item.id)).toEqual(['rule', 'url']);
    expect(filters.filterCaptureItems(items, 'connreset', 10).map((item) => item.id)).toEqual(['error']);
  });

  it('支持 host/path/status/mime/duration 过滤与 - 取反', () => {
    const items = [
      sample('a'),
      sample('b', { host: 'ads.example.com', path: '/ads.js', statusCode: 302, mimeType: 'application/javascript', timing: { duration: 900 } }),
      sample('c', { host: 'cdn.example.com', path: '/v1/logo.png', statusCode: 500, mimeType: 'image/png', timing: { duration: 40 } })
    ];
    const ids = (query: string): string[] => filters.filterCaptureItems(items, query, 10).map((item) => item.id).sort();
    expect(ids('host:example.com')).toEqual(['a', 'b', 'c']);
    expect(ids('path:/v1')).toEqual(['a', 'c']);
    expect(ids('status:2xx')).toEqual(['a']);
    expect(ids('status:300-499')).toEqual(['b']);
    expect(ids('type:json')).toEqual(['a']);
    expect(ids('mime:image')).toEqual(['c']);
    expect(ids('duration:>500')).toEqual(['b']);
    expect(ids('duration:100')).toEqual(['a', 'b']);
    expect(ids('-host:ads -status:500 type:json')).toEqual(['a']);
    expect(ids('time:<50')).toEqual(['c']);
  });

  it('解析保留字段别名与取反标记，limit 从最新开始截取', () => {
    expect(filters.parseCaptureFilter('-code:>=400 time:>100 plain')).toEqual([
      { field: 'status', value: '>=400', negate: true },
      { field: 'duration', value: '>100', negate: false },
      { field: 'keyword', value: 'plain', negate: false }
    ]);
    const items = [sample('old'), sample('new')];
    expect(filters.filterCaptureItems(items, '', 1).map((item) => item.id)).toEqual(['new']);
  });

  it('CaptureStore.filter 与暂停开关共享同一过滤逻辑', () => {
    const store = new core.CaptureStore(10);
    const ctx = {
      ...sample('stored'),
      id: 'stored',
      startedAt: 1,
      isHttps: true,
      httpVersion: '1.1',
      reqHeaders: {},
      resHeaders: { 'content-type': 'application/json' },
      reqBody: null,
      resBody: null,
      matchedRules: [{ raw: 'api.example.com resBody://{users}', id: 'r', line: 1, pattern: 'api.example.com', operators: [], enabled: true }]
    } as Parameters<typeof store.push>[0];
    store.push(ctx);
    expect(store.filter('host:example.com', 10).map((item) => item.id)).toEqual(['stored']);
    expect(store.filter('-status:200', 10)).toEqual([]);
    store.setPaused(true);
    store.push({ ...ctx, id: 'ignored' });
    expect(store.size).toBe(1);
    expect(store.isPaused).toBe(true);
    store.setPaused(false);
    store.push({ ...ctx, id: 'added' });
    expect(store.filter('', 10).map((item) => item.id)).toEqual(['added', 'stored']);
  });
});

describe('抓包导出（纯函数）', () => {
  it('JSON 导出保留全部摘要字段', () => {
    const parsed = JSON.parse(helpers.buildJsonExport([sample('a')]));
    expect(parsed[0].id).toBe('a');
    expect(parsed[0].url).toBe('https://api.example.com/v1/users?id=1');
  });

  it('CSV 导出转义引号、逗号并包含 BOM 与表头', () => {
    const csv = helpers.buildCsvExport([sample('a', { path: '/v1/a,b', error: 'say "hi"' })]);
    expect(csv.startsWith('\uFEFFid,startedAt')).toBe(true);
    expect(csv).toContain('"/v1/a,b"');
    expect(csv).toContain('"say ""hi"""');
  });

  it('cURL 导出含方法、转义 URL、请求头与请求体', () => {
    const text = helpers.buildCurlExport([{
      ...sample('a'),
      method: 'POST',
      url: "https://a.com/x?y=it's",
      reqHeaders: { 'x-test': 'yes' },
      reqBody: '{"a":1}'
    }]);
    expect(text).toContain("curl -X POST 'https://a.com/x?y=it'\\''s'");
    expect(text).toContain("-H 'x-test: yes'");
    expect(text).toContain("--data-binary '{\"a\":1}'");
    expect(helpers.buildCurlExport([])).toBe('');
  });
});

describe('暂停状态与查询拼装', () => {
  it('localStorage 读写暂停偏好，缺失存储时返回默认值', () => {
    expect(helpers.readPausePreference()).toBe(false);
    helpers.writePausePreference(true);
    expect(storage.get(helpers.PAUSE_STORAGE_KEY)).toBe('1');
    expect(helpers.readPausePreference()).toBe(true);
    helpers.writePausePreference(false);
    expect(helpers.readPausePreference()).toBe(false);
    expect(helpers.readPausePreference(null)).toBe(false);
  });

  it('composeCaptureQuery 合并关键字与取反字段', () => {
    expect(helpers.composeCaptureQuery(' login ', ['-status:404', 'host:api.example.com', ' ']))
      .toBe('login -status:404 host:api.example.com');
  });
});

describe('管理端暂停与实时推送', () => {
  it('POST /api/captures/pause 更新 CaptureStore，SSE 收到 pause 与 status 事件', async () => {
    const { CaptureStore, ManageServer, RuleEngine } = await import('../src/index');
    const store = new CaptureStore();
    const server = await new ManageServer({
      port: 0,
      engine: new RuleEngine({ raw: '', values: {} }),
      captures: store
    }).listen();
    const base = `http://127.0.0.1:${server.listeningPort}`;
    const controller = new AbortController();
    try {
      const stream = await fetch(`${base}/api/events`, { signal: controller.signal });
      expect(stream.headers.get('content-type')).toContain('text/event-stream');
      const reader = stream.body!.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      const readUntil = async (needle: string): Promise<void> => {
        while (!buffer.includes(needle)) {
          const { value, done } = await reader.read();
          if (done) throw new Error('SSE stream closed unexpectedly');
          buffer += decoder.decode(value, { stream: true });
        }
      };
      await readUntil('event: status');
      expect(buffer).toContain('"paused":false');

      const response = await fetch(`${base}/api/captures/pause`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ paused: true })
      });
      expect(response.status).toBe(200);
      expect(store.isPaused).toBe(true);
      expect(await (await fetch(`${base}/api/status`)).json()).toMatchObject({ capturesPaused: true });
      await readUntil('"change":"pause"');
      expect(buffer).toContain('"paused":true');
      await readUntil('"capturesPaused":true');
      expect(buffer).toContain('event: status');
      controller.abort();
      await reader.cancel().catch(() => undefined);
    } finally {
      controller.abort();
      await server.close();
    }
  });
});
