import { describe, expect, it } from 'vitest';
import { CaptureStore } from '../src/core/capture-store';
import { parseCaptureImport, parseHar, parseJproxyJson } from '../src/core/capture-import';
import { RuleEngine } from '../src/rules/engine';
import { ManageServer } from '../src/manage/server';

function harOf(entries: unknown[]): string {
  return JSON.stringify({ log: { version: '1.2', creator: { name: 'test', version: '1' }, entries } });
}

const sampleEntry = {
  startedDateTime: '2024-01-02T03:04:05.000Z',
  time: 120,
  request: {
    method: 'POST',
    url: 'https://api.example.com/v1/items?x=1',
    httpVersion: 'HTTP/1.1',
    headers: [
      { name: 'Content-Type', value: 'application/json' },
      { name: 'Cookie', value: 'a=1' }
    ],
    postData: { mimeType: 'application/json', text: '{"a":1}' }
  },
  response: {
    status: 201,
    statusText: 'Created',
    httpVersion: 'HTTP/2',
    headers: [
      { name: 'content-type', value: 'application/json; charset=utf-8' },
      { name: 'content-encoding', value: 'gzip' }
    ],
    content: { size: 11, mimeType: 'application/json', text: '{"ok":true}' }
  },
  timings: { dns: 1, connect: 2, wait: 30, receive: 87 },
  serverIPAddress: '93.184.216.34'
};

describe('capture import parser', () => {
  it('parses HAR 1.2 entries into imported capture contexts', () => {
    const result = parseCaptureImport(harOf([sampleEntry]), { source: 'chrome.har', now: 1000 });
    expect(result.format).toBe('har');
    expect(result.captures).toHaveLength(1);
    const ctx = result.captures[0];
    expect(ctx).toMatchObject({
      method: 'POST',
      url: 'https://api.example.com/v1/items?x=1',
      host: 'api.example.com',
      path: '/v1/items?x=1',
      statusCode: 201,
      statusMessage: 'Created',
      targetIp: '93.184.216.34',
      targetPort: 443,
      imported: true,
      importSource: 'chrome.har',
      importFormat: 'har',
      importedAt: 1000
    });
    expect(ctx.reqHeaders['content-type']).toBe('application/json');
    expect(ctx.reqHeaders.cookie).toBe('a=1');
    expect(ctx.reqBody?.toString('utf8')).toBe('{"a":1}');
    expect(ctx.resBody?.toString('utf8')).toBe('{"ok":true}');
    // HAR 正文已解压，导入时移除 content-encoding 并同步 content-length（如存在）
    expect(ctx.resHeaders['content-encoding']).toBeUndefined();
    expect(ctx.timing).toMatchObject({ dns: 1, connect: 2, firstByte: 30, duration: 120 });
    expect(ctx.id).toMatch(/^imp-[A-Za-z0-9-]+$/);
  });

  it('supports base64 content, warnings and skipped entries', () => {
    const entry = {
      ...sampleEntry,
      request: { ...sampleEntry.request, url: '' },
    };
    const second = {
      ...sampleEntry,
      response: {
        ...sampleEntry.response,
        content: { size: 3, mimeType: 'image/png', text: 'AQID', encoding: 'base64' }
      }
    };
    const result = parseCaptureImport(JSON.stringify({ log: { entries: [entry, second] } }));
    expect(result.total).toBe(2);
    expect(result.skipped).toBe(1);
    expect(result.captures).toHaveLength(1);
    expect(result.captures[0].resBody?.toString('hex')).toBe('010203');
  });

  it('parses jProxy JSON export and preserves matched rules', () => {
    const json = JSON.stringify([
      {
        id: 'old',
        startedAt: 1700000000000,
        method: 'GET',
        url: 'https://example.com/a',
        statusCode: 200,
        mimeType: 'application/json',
        reqHeaders: { Accept: 'application/json' },
        matchedRules: ['example.com/*  resBody://x']
      }
    ]);
    const result = parseCaptureImport(json, { source: 'jproxy.json', now: 2000 });
    expect(result.format).toBe('json');
    expect(result.captures[0]).toMatchObject({
      method: 'GET',
      url: 'https://example.com/a',
      host: 'example.com',
      path: '/a',
      statusCode: 200,
      importSource: 'jproxy.json',
      importFormat: 'json',
      imported: true
    });
    expect(result.captures[0].reqHeaders.accept).toBe('application/json');
    expect(result.captures[0].resHeaders['content-type']).toBe('application/json');
    expect(result.captures[0].matchedRules[0].raw).toBe('example.com/*  resBody://x');
  });

  it('rejects invalid content with readable errors', () => {
    expect(() => parseCaptureImport('')).toThrow();
    expect(() => parseCaptureImport('not json')).toThrow(/HAR/);
    expect(() => parseCaptureImport('{"foo":1}')).toThrow();
    expect(() => parseHar('{"log":{}}')).toThrow();
    expect(() => parseJproxyJson('{"foo":1}')).toThrow();
  });
});

describe('CaptureStore facets and imported scope', () => {
  it('counts facets by matched rule and unmatched without affecting rule filtering', () => {
    const store = new CaptureStore(10);
    const base = {
      startedAt: 1,
      method: 'GET',
      url: 'https://a.com/1',
      host: 'a.com',
      path: '/1',
      isHttps: true,
      httpVersion: '1.1',
      reqHeaders: {},
      resHeaders: {},
      reqBody: null,
      resBody: null,
      statusCode: 200,
      timing: {},
      meta: {}
    };
    const rule = (raw: string) => ({ id: raw, line: 1, raw, pattern: raw, patternType: 'all' as const, operators: [], enabled: true });
    store.push({ ...base, id: 'a', matchedRules: [rule('r1')] } as never);
    store.push({ ...base, id: 'b', matchedRules: [rule('r1'), rule('r2')] } as never);
    store.push({ ...base, id: 'c', matchedRules: [] } as never);
    const facets = store.facets('');
    expect(facets.total).toBe(3);
    expect(facets.unmatched).toBe(1);
    expect(facets.rules).toEqual([{ rule: 'r1', count: 2 }, { rule: 'r2', count: 1 }]);
    expect(store.filter('', 10, 'r1').map((ctx) => ctx.id)).toEqual(['b', 'a']);
    expect(store.filter('', 10, '', true).map((ctx) => ctx.id)).toEqual(['c']);
  });
});

describe('ManageServer capture import API', () => {
  it('imports HAR into separate store, lists it in imported scope and exports it', async () => {
    const engine = new RuleEngine({ raw: 'example.com  resBody://ok', values: {} });
    const captures = new CaptureStore();
    const server = await new ManageServer({ port: 0, engine, captures }).listen();
    const base = `http://127.0.0.1:${server.listeningPort}`;
    try {
      const imported = await fetch(`${base}/api/captures/import`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ content: harOf([sampleEntry]), filename: 'other.har' })
      });
      expect(imported.status).toBe(200);
      const payload = (await imported.json()) as {
        imported: number;
        skipped: number;
        format: string;
        package: string;
        importTabs: Array<{ name: string; count: number }>;
      };
      expect(payload).toMatchObject({ imported: 1, skipped: 0, format: 'har', package: 'other.har' });
      expect(payload.importTabs).toEqual([{ name: 'other.har', count: 1 }]);
      expect(server.importedCaptures.size).toBe(1);
      expect(captures.size).toBe(0);

      const live = (await (await fetch(`${base}/api/captures`)).json()) as {
        items: unknown[];
        importedTotal: number;
        importTabs: Array<{ name: string; count: number }>;
      };
      expect(live.items).toHaveLength(0);
      expect(live.importedTotal).toBe(1);
      expect(live.importTabs).toEqual([{ name: 'other.har', count: 1 }]);

      const importedList = (await (await fetch(`${base}/api/captures?source=imported&package=other.har`)).json()) as {
        total: number;
        items: Array<{ id: string; imported: boolean; importSource: string }>;
        source: string;
        package: string;
        importTabs: Array<{ name: string; count: number }>;
      };
      expect(importedList.source).toBe('imported');
      expect(importedList.package).toBe('other.har');
      expect(importedList.importTabs).toEqual([{ name: 'other.har', count: 1 }]);
      expect(importedList.items[0]).toMatchObject({ imported: true, importSource: 'other.har' });

      // 不同包各自一个 TAB；同名包重复导入覆盖旧内容而不是追加
      const second = await fetch(`${base}/api/captures/import`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ content: harOf([sampleEntry, sampleEntry]), filename: 'second.har' })
      });
      expect(((await second.json()) as { imported: number }).imported).toBe(2);
      const renamed = await fetch(`${base}/api/captures/import`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ content: harOf([sampleEntry]), filename: 'other.har' })
      });
      expect(((await renamed.json()) as { importTabs: Array<{ name: string; count: number }> }).importTabs).toEqual([
        { name: 'second.har', count: 2 },
        { name: 'other.har', count: 1 }
      ]);
      expect(server.importedCaptures.size).toBe(3);

      const onlySecond = (await (await fetch(`${base}/api/captures?source=imported&package=second.har`)).json()) as {
        items: Array<{ id: string }>;
      };
      expect(onlySecond.items).toHaveLength(2);

      const currentOther = (await (await fetch(`${base}/api/captures?source=imported&package=other.har`)).json()) as {
        items: Array<{ id: string }>;
      };
      const detail = await (await fetch(`${base}/api/captures/${currentOther.items[0].id}`)).json();
      expect(detail).toMatchObject({ imported: true, importSource: 'other.har', statusCode: 201 });

      const har = await (await fetch(`${base}/api/export?source=imported&package=second.har`)).json();
      expect(har.log.entries).toHaveLength(2);
      expect(har.log.entries[0].request.url).toBe('https://api.example.com/v1/items?x=1');

      // 清空单个导入包只移除该包
      await fetch(`${base}/api/captures?source=imported&package=second.har`, { method: 'DELETE' });
      expect(server.importedCaptures.size).toBe(1);
      // 清空实时抓包不影响导入记录
      await fetch(`${base}/api/captures`, { method: 'DELETE' });
      expect(server.importedCaptures.size).toBe(1);
      await fetch(`${base}/api/captures?source=imported`, { method: 'DELETE' });
      expect(server.importedCaptures.size).toBe(0);
    } finally {
      await server.close();
    }
  });

  it('returns 400 for invalid import payloads and supports direct HAR body', async () => {
    const engine = new RuleEngine({ raw: '', values: {} });
    const server = await new ManageServer({ port: 0, engine, captures: new CaptureStore() }).listen();
    const base = `http://127.0.0.1:${server.listeningPort}`;
    try {
      const bad = await fetch(`${base}/api/captures/import`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{"content":"not json"}'
      });
      expect(bad.status).toBe(400);
      const direct = await fetch(`${base}/api/captures/import?filename=direct.har`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: harOf([sampleEntry])
      });
      expect(direct.status).toBe(200);
      expect(((await direct.json()) as { imported: number }).imported).toBe(1);
    } finally {
      await server.close();
    }
  });
});
