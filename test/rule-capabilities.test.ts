import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BUILTIN_OPERATORS,
  RuleEngine,
  applyPlugins,
  compilePattern,
  createBuiltinOperators,
  createRequestContext,
  describeOperator,
  extractValueRefs,
  getOperatorReference,
  getPlugin,
  getPlugins,
  matchRule,
  matchRules,
  parseOperators,
  parseReplaceExpression,
  parseRules,
  registerPlugin,
  registerScriptHandler,
  serializeRules,
  startForwardProxy,
  testPattern,
  unregisterPlugin,
  validateRules,
  wildcardToRegExp
} from '../src/index';
import type { JProxyPlugin, RequestContext } from '../src/index';
import { parseRuleTail } from '../src/rules/parser';
import { getScriptHandler } from '../src/rules/operators';

function ctxFor(url = 'http://a.com/path?q=1', reqHeaders: Record<string, string> = {}): RequestContext {
  return createRequestContext({ method: 'GET', url, reqHeaders });
}

async function applyBoth(engine: RuleEngine, ctx: RequestContext, responseBody = 'original'): Promise<void> {
  await engine.applyRequest(ctx);
  ctx.resBody = Buffer.from(responseBody);
  await engine.applyResponse(ctx);
}

let tempDir: string | undefined;
const registeredPlugins: string[] = [];

afterEach(async () => {
  for (const name of registeredPlugins.splice(0)) unregisterPlugin(name);
  if (tempDir) {
    await fs.rm(tempDir, { recursive: true, force: true });
    tempDir = undefined;
  }
  vi.useRealTimers();
});

describe('操作符清单与引擎扩展点', () => {
  it('22 个内置操作符均可创建、注册并带说明', () => {
    const operators = createBuiltinOperators();
    expect(operators).toHaveLength(22);
    expect([...operators.map((op) => op.name)].sort()).toEqual([...BUILTIN_OPERATORS].sort());
    expect(operators.every((op) => op.description)).toBe(true);

    const engine = new RuleEngine();
    expect(engine.operatorNames().sort()).toEqual([...BUILTIN_OPERATORS].sort());
    const bare = new RuleEngine({ builtins: false });
    expect(bare.operatorNames()).toEqual([]);
    bare.registerOperator({ name: 'only-custom', onRequest: (_v, api) => { api.ctx.meta.only = true; } });
    expect(bare.operatorNames()).toEqual(['only-custom']);
  });

  it('values / setRuleSet / setLogSink 公共 API 按契约工作', async () => {
    const engine = new RuleEngine({ values: { greeting: 'hello' } });
    expect(engine.values.greeting).toBe('hello');
    const logs: string[] = [];
    engine.setLogSink((message) => logs.push(message));
    engine.registerOperator({ name: 'x-log', onRequest: (_value, api) => api.log('from-op') });
    const set = parseRules('a.com  x-log://v');
    engine.setRuleSet(set);
    expect(engine.getRuleSet()).toBe(set);
    await engine.applyRequest(ctxFor());
    expect(logs).toContain('from-op');
  });

  it('excludeFilter 在非完整 URL 上安全回退为原 URL 匹配', async () => {
    const engine = new RuleEngine({ raw: '*  host://up.example  excludeFilter:///skip/*' });
    const ctx = createRequestContext({ method: 'GET', url: 'not-a-url', reqHeaders: {} });
    await engine.applyRequest(ctx);
    expect(ctx.reqHeaders.host).toBe('up.example');
  });

  it('操作符参考覆盖全部内置操作符并提供阶段与语法', () => {
    const refs = getOperatorReference();
    expect(refs.map((ref) => ref.name)).toEqual([...BUILTIN_OPERATORS]);
    for (const ref of refs) {
      expect(ref.phase).toMatch(/^(request|response|both)$/);
      expect(ref.syntax).toContain('://');
      expect(describeOperator(ref.name)).toEqual(ref);
    }
    expect(describeOperator('not-an-operator')).toBeUndefined();
  });
});

describe('请求阶段操作符', () => {
  it('reqHeaders 支持 JSON、文本行、key=value 与 {name} 引用（键名小写）', async () => {
    const engine = new RuleEngine({
      values: { token: 't-1' },
      raw: [
        'a.com  reqHeaders://{"X-Token":"{token}"}',
        'b.com  reqHeaders://{hdr}',
        '```hdr',
        'X-Line: one',
        'x-eq=two',
        '# ignored',
        '```'
      ].join('\n')
    });
    const a = ctxFor('http://a.com/');
    await engine.applyRequest(a);
    expect(a.reqHeaders['x-token']).toBe('t-1');

    const b = ctxFor('http://b.com/');
    await engine.applyRequest(b);
    expect(b.reqHeaders['x-line']).toBe('one');
    expect(b.reqHeaders['x-eq']).toBe('two');
    expect(b.reqHeaders['# ignored']).toBeUndefined();
  });

  it('host / realIp / proxy 分别改写 Host、IP 头与上游代理', async () => {
    const engine = new RuleEngine({ raw: 'a.com  host://upstream.example  realIp://203.0.113.9  proxy://127.0.0.1:8888' });
    const ctx = ctxFor();
    await engine.applyRequest(ctx);
    expect(ctx.reqHeaders.host).toBe('upstream.example');
    expect(ctx.host).toBe('a.com');
    expect(ctx.reqHeaders['x-forwarded-for']).toBe('203.0.113.9');
    expect(ctx.reqHeaders['x-real-ip']).toBe('203.0.113.9');
    expect(ctx.upstreamProxy).toBe('127.0.0.1:8888');
  });

  it('method / reqBody / reqReplace 依次生效，空 method 不改原方法', async () => {
    const engine = new RuleEngine({ raw: 'a.com  method://post  reqBody://foo foo  reqReplace:///foo/g=bar' });
    const ctx = ctxFor();
    await engine.applyRequest(ctx);
    expect(ctx.method).toBe('POST');
    expect(ctx.reqBody?.toString()).toBe('bar bar');

    const keep = new RuleEngine({ raw: 'a.com  method://' });
    const keepCtx = ctxFor();
    await keep.applyRequest(keepCtx);
    expect(keepCtx.method).toBe('GET');
  });

  it('urlParams 追加参数并同步 path/upstreamUrl，可覆盖 target', async () => {
    const engine = new RuleEngine({ raw: 'a.com  target://127.0.0.1:9000  urlParams://?a=1&b=2' });
    const ctx = ctxFor();
    await engine.applyRequest(ctx);
    expect(ctx.url).toBe('http://a.com/path?q=1&a=1&b=2');
    expect(ctx.path).toBe('/path?q=1&a=1&b=2');
    expect(ctx.upstreamUrl).toBe(ctx.url);

    const withQuery = new RuleEngine({ raw: 'b.com  urlParams://a=1' });
    const ctxB = ctxFor('http://b.com/p');
    await withQuery.applyRequest(ctxB);
    expect(ctxB.url).toBe('http://b.com/p?a=1');

    const logs: string[] = [];
    const broken = new RuleEngine({ onLog: (message) => logs.push(message), raw: '*  urlParams://a=1' });
    const ctxC = createRequestContext({ method: 'GET', url: 'not-a-url', reqHeaders: {} });
    await broken.applyRequest(ctxC);
    expect(logs.join('\n')).toContain('urlParams failed: not-a-url');
  });

  it('target 保留原路径，带路径的目标直接覆盖，非法目标记录日志', async () => {
    const logs: string[] = [];
    const engine = new RuleEngine({
      onLog: (message) => logs.push(message),
      raw: [
        'a.com  target://127.0.0.1:8080',
        'b.com  target://https://up.example/v2',
        'c.com  target://::::'
      ].join('\n')
    });
    const a = ctxFor('http://a.com/jv/list?x=1');
    await engine.applyRequest(a);
    expect(a.upstreamUrl).toBe('http://127.0.0.1:8080/jv/list?x=1');

    const b = ctxFor('http://b.com/ignored');
    await engine.applyRequest(b);
    expect(b.upstreamUrl).toBe('https://up.example/v2');

    const c = ctxFor('http://c.com/');
    await engine.applyRequest(c);
    expect(c.upstreamUrl).toBeUndefined();
    expect(logs.join('\n')).toContain('invalid target: ::::');
  });

  it('file 命中返回文件内容与 MIME，缺文件时 404 并记录日志', async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'jproxy-rules-'));
    const file = path.join(tempDir, 'mock.json');
    await fs.writeFile(file, '{"ok":true}');
    const logs: string[] = [];
    const engine = new RuleEngine({ onLog: (message) => logs.push(message), raw: `a.com  file://${file}` });
    const ctx = ctxFor();
    await engine.applyRequest(ctx);
    expect(ctx.shortCircuit?.statusCode).toBe(200);
    expect(ctx.shortCircuit?.headers['content-type']).toBe('application/json; charset=utf-8');
    expect(ctx.shortCircuit?.body.toString()).toBe('{"ok":true}');

    const missing = new RuleEngine({ onLog: (message) => logs.push(message), raw: 'b.com  file:///definitely/not/here.txt' });
    const ctxB = ctxFor('http://b.com/');
    await missing.applyRequest(ctxB);
    expect(ctxB.shortCircuit?.statusCode).toBe(404);
    expect(ctxB.shortCircuit?.body.toString()).toContain('file not found:');
    expect(logs.join('\n')).toContain('file operator failed:');

    const home = new RuleEngine({ raw: 'c.com  file://~/__jproxy_missing_file__' });
    const ctxC = ctxFor('http://c.com/');
    await home.applyRequest(ctxC);
    expect(ctxC.shortCircuit?.body.toString()).toContain(path.join(os.homedir(), '__jproxy_missing_file__'));
  });

  it('log 写入抓包 meta 并调用日志回调', async () => {
    const logs: string[] = [];
    const engine = new RuleEngine({
      onLog: (message) => logs.push(message),
      values: { who: 'world' },
      raw: 'a.com  log://hello-{who}  log://second'
    });
    const ctx = ctxFor();
    await engine.applyRequest(ctx);
    expect(ctx.meta.logs).toEqual(['hello-world', 'second']);
    expect(logs).toContain(`[${ctx.id}] hello-world`);
    expect(logs).toContain(`[${ctx.id}] second`);
  });

  it('script 调用已注册（含异步）钩子，未注册时记录日志', async () => {
    const seen: string[] = [];
    registerScriptHandler('capability-hook-direct', (name, ctx) => { seen.push(name); ctx.meta.direct = true; });
    expect(getScriptHandler('capability-hook-direct')).toBeTypeOf('function');

    const logs: string[] = [];
    const engine = new RuleEngine({
      onLog: (message) => logs.push(message),
      raw: [
        'a.com  script://capability-hook-direct',
        'b.com  script://capability-hook-async',
        'c.com  script://capability-hook-missing'
      ].join('\n')
    });
    engine.registerScript('capability-hook-async', async (name, ctx) => {
      await Promise.resolve();
      seen.push(name);
      ctx.meta.async = true;
    });

    const a = ctxFor();
    await engine.applyRequest(a);
    expect(a.meta.direct).toBe(true);
    expect(seen).toContain('capability-hook-direct');

    const b = ctxFor('http://b.com/');
    await engine.applyRequest(b);
    expect(b.meta.async).toBe(true);
    expect(seen).toContain('capability-hook-async');

    await engine.applyRequest(ctxFor('http://c.com/'));
    expect(logs.join('\n')).toContain('script handler not found: capability-hook-missing');
  });

  it('redirect 支持显式 3xx 状态码，非 3xx 被拒绝并记录日志', async () => {
    const logs: string[] = [];
    const engine = new RuleEngine({
      onLog: (message) => logs.push(message),
      raw: 'a.com  redirect://307 https://b.com/new\nc.com  redirect://500 https://b.com/no'
    });
    const a = ctxFor();
    await engine.applyRequest(a);
    expect(a.shortCircuit?.statusCode).toBe(307);
    expect(a.shortCircuit?.headers.location).toBe('https://b.com/new');

    const c = ctxFor('http://c.com/');
    await engine.applyRequest(c);
    expect(c.shortCircuit).toBeUndefined();
    expect(logs.join('\n')).toContain('redirect status must be 3xx');
  });
});

describe('响应阶段操作符', () => {
  it('resHeaders 支持 JSON 与文本行并小写化键名', async () => {
    const engine = new RuleEngine({
      raw: [
        'a.com  resHeaders://{"X-Mock":"yes"}',
        'b.com  resHeaders://{hdr}',
        '```hdr',
        'X-Line: one',
        '```'
      ].join('\n')
    });
    const a = ctxFor();
    await applyBoth(engine, a);
    expect(a.resHeaders['x-mock']).toBe('yes');

    const b = ctxFor('http://b.com/');
    await applyBoth(engine, b);
    expect(b.resHeaders['x-line']).toBe('one');
  });

  it('resCookies 支持 JSON 与多行文本两种写法', async () => {
    const engine = new RuleEngine({
      raw: [
        'a.com  resCookies://{"token":"abc","theme":"dark"}',
        'b.com  resCookies://{cookies}',
        '```cookies',
        'token=abc',
        'theme=dark',
        '```'
      ].join('\n')
    });
    const a = ctxFor();
    await applyBoth(engine, a);
    expect(a.resHeaders['set-cookie']).toBe('token=abc, theme=dark');

    const b = ctxFor('http://b.com/');
    await applyBoth(engine, b);
    expect(b.resHeaders['set-cookie']).toBe('token=abc, theme=dark');

    const fallback = new RuleEngine({
      raw: 'c.com  resCookies://{bad}\n```bad\n{"token":\n```'
    });
    const c = ctxFor('http://c.com/');
    await applyBoth(fallback, c);
    expect(c.resHeaders['set-cookie']).toBe('{"token":');
  });

  it('resBody 与 resReplace 改写响应体并移除压缩/长度头', async () => {
    const logs: string[] = [];
    const engine = new RuleEngine({
      onLog: (message) => logs.push(message),
      raw: [
        'a.com  resBody://hello world  resReplace:///world/g=there',
        'b.com  resReplace:///world/g=there',
        'c.com  resReplace:///world/g=there'
      ].join('\n')
    });
    const a = ctxFor();
    a.resHeaders['content-encoding'] = 'gzip';
    a.resHeaders['content-length'] = '9';
    await engine.applyRequest(a);
    await engine.applyResponse(a);
    expect(a.resBody?.toString()).toBe('hello there');
    expect(a.resHeaders['content-encoding']).toBeUndefined();
    expect(a.resHeaders['content-length']).toBeUndefined();

    const b = ctxFor('http://b.com/');
    b.resBody = Buffer.from('world world');
    await engine.applyRequest(b);
    await engine.applyResponse(b);
    expect(b.resBody?.toString()).toBe('there there');

    const c = ctxFor('http://c.com/');
    c.resBody = null;
    await engine.applyRequest(c);
    await engine.applyResponse(c);
    expect(c.resBody).toBeNull();

    const invalid = new RuleEngine({ onLog: (m) => logs.push(m), raw: 'd.com  resReplace://no-equals' });
    const d = ctxFor('http://d.com/');
    await applyBoth(invalid, d);
    expect(logs.join('\n')).toContain('invalid resReplace: no-equals');
  });

  it('statusCode 接受 3 位数字与 3 位前缀，越界或非数字不生效', async () => {
    const engine = new RuleEngine({
      raw: [
        'a.com  statusCode://418',
        'b.com  statusCode://201abc',
        'c.com  statusCode://99',
        'd.com  statusCode://600',
        'e.com  statusCode://abc'
      ].join('\n')
    });
    const code = async (host: string) => {
      const ctx = ctxFor(`http://${host}/`);
      await applyBoth(engine, ctx);
      return ctx.statusCode;
    };
    expect(await code('a.com')).toBe(418);
    expect(await code('b.com')).toBe(201);
    expect(await code('c.com')).toBe(200);
    expect(await code('d.com')).toBe(200);
    expect(await code('e.com')).toBe(200);
  });

  it('cache 与 disableCache 分别设置缓存头', async () => {
    const engine = new RuleEngine({ raw: 'a.com  cache://max-age=60\nb.com  disableCache://ignored' });
    const a = ctxFor();
    await applyBoth(engine, a);
    expect(a.resHeaders['cache-control']).toBe('max-age=60');

    const b = ctxFor('http://b.com/');
    await applyBoth(engine, b);
    expect(b.resHeaders['cache-control']).toBe('no-store, no-cache, must-revalidate');
    expect(b.resHeaders.pragma).toBe('no-cache');
    expect(b.resHeaders.expires).toBe('0');
  });

  it('delay 延迟响应并限制在 [0, 60000]，非数字不延迟', async () => {
    const engine = new RuleEngine({ raw: 'a.com  delay://99999999' });
    vi.useFakeTimers();
    try {
      const ctx = ctxFor();
      await engine.applyRequest(ctx);
      const applying = engine.applyResponse(ctx);
      expect(vi.getTimerCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(60000);
      await applying;
    } finally {
      vi.useRealTimers();
    }

    const noDelay = new RuleEngine({ raw: 'a.com  delay://abc' });
    const ctx = ctxFor();
    await noDelay.applyRequest(ctx);
    const start = Date.now();
    await noDelay.applyResponse(ctx);
    expect(Date.now() - start).toBeLessThan(100);
  });
});

describe('excludeFilter 与规则优先级', () => {
  it('URL 与路径形式的 excludeFilter 在请求/响应两阶段都跳过整条规则', async () => {
    const engine = new RuleEngine({
      raw: 'a.com  target://127.0.0.1:9000  resBody://blocked  excludeFilter:///skip/*  excludeFilter://*/ignored/*'
    });

    for (const url of ['http://a.com/skip/x', 'http://a.com/ignored/x']) {
      const ctx = ctxFor(url);
      await applyBoth(engine, ctx);
      expect(ctx.upstreamUrl).toBeUndefined();
      expect(ctx.resBody?.toString()).toBe('original');
    }

    const kept = ctxFor('http://a.com/ok');
    await applyBoth(engine, kept);
    expect(kept.upstreamUrl).toBe('http://127.0.0.1:9000/ok');
    expect(kept.resBody?.toString()).toBe('blocked');
  });

  it('低优先级规则先执行，高优先级规则可覆盖', async () => {
    const engine = new RuleEngine({
      raw: [
        '*  resHeaders://{"x-level":"low"}',
        '*.example.com  resHeaders://{"x-level":"mid"}',
        'a.example.com  resHeaders://{"x-level":"high"}'
      ].join('\n')
    });
    const ctx = ctxFor('http://a.example.com/');
    await applyBoth(engine, ctx);
    expect(ctx.resHeaders['x-level']).toBe('high');

    const mid = ctxFor('http://b.example.com/');
    await applyBoth(engine, mid);
    expect(mid.resHeaders['x-level']).toBe('mid');
  });

  it('匹配顺序为 exact > wildcard > regexp > path > all，同级按行号', () => {
    const set = parseRules(String.raw`a.example.com  log://exact
*.example.com  log://wildcard
/https:\/\/a\.example\.com\/api/  log://regexp
/api/*  log://path
*  log://all
a.example.com  log://exact2
!b.example.com  log://disabled`);
    const hits = matchRules(set.rules, 'https://a.example.com/api/x').map((rule) => rule.operators[0].value);
    expect(hits).toEqual(['exact', 'exact2', 'wildcard', 'regexp', 'path', 'all']);
    expect(hits).not.toContain('disabled');
  });

  it('带 g 标志的正则与 *.host 通配在连续请求中稳定匹配', () => {
    const set = parseRules(String.raw`/repeat/g  log://regex
*.example.com  log://wild
/api/*  log://path`);
    for (let i = 0; i < 3; i++) {
      expect(matchRule(set.rules[0], 'http://any.com/repeat')).toBe(true);
      expect(matchRule(set.rules[1], 'http://example.com/')).toBe(true);
      expect(matchRule(set.rules[1], 'http://sub.example.com/')).toBe(true);
      expect(matchRule(set.rules[1], 'http://notexample.com/')).toBe(false);
      expect(matchRule(set.rules[2], 'http://any.com/api/x')).toBe(true);
      expect(matchRule(set.rules[2], 'http://any.com/other')).toBe(false);
    }
    expect(matchRule(set.rules[1], 'not-a-url')).toBe(false);
  });
});

describe('解析器', () => {
  it('注释/分组/禁用/值块原样保留，未闭合值块在文件末尾收尾', () => {
    const raw = `# note
@group-a
!b.com  statusCode://500
a.com  resBody://{payload}
\`\`\`payload
  indented line
{"a":1}
\`\`\`
c.com  log://after-block`;
    const set = parseRules(raw, 'unit');
    expect(set.rules).toHaveLength(3);
    expect(set.rules[0].group).toBe('group-a');
    expect(set.rules[0].enabled).toBe(false);
    expect(set.rules[1].source).toBe('unit');
    expect(set.rules[1].line).toBe(4);
    expect(set.values.payload).toBe('  indented line\n{"a":1}');

    const unclosed = parseRules('a.com  log://x\n```v\nvalue');
    expect(unclosed.values.v).toBe('value');
  });

  it('serializeRules 往返保留规则、分组、禁用状态与值块', () => {
    const raw = `@g
!a.com  target://127.0.0.1:8080  reqHeaders://{"x":"1"}
b.com  127.0.0.1:9000  statusCode://201
\`\`\`body
hello
world
\`\`\``;
    const original = parseRules(raw);
    const back = parseRules(serializeRules(original));
    expect(back.values).toEqual(original.values);
    expect(back.rules.map((rule) => ({
      pattern: rule.pattern,
      operators: rule.operators,
      enabled: rule.enabled,
      group: rule.group
    }))).toEqual(original.rules.map((rule) => ({
      pattern: rule.pattern,
      operators: rule.operators,
      enabled: rule.enabled,
      group: rule.group
    })));
  });

  it('裸地址、IPv6 与常见协议被识别为 target；已知 scheme 仍按操作符解析', () => {
    expect(parseRuleTail('127.0.0.1:8080  resBody://ok').operators.map((op) => op.name)).toEqual(['target', 'resBody']);
    expect(parseRuleTail('[::1]:8080').operators[0]).toMatchObject({ name: 'target', value: '[::1]:8080' });
    for (const scheme of ['http://a.com', 'https://a.com', 'ws://a.com', 'wss://a.com', 'http2://a.com', 'tcp://a.com']) {
      expect(parseRuleTail(scheme).operators[0].name).toBe('target');
    }
    expect(parseRuleTail('target://http://a.com').operators).toEqual([
      { name: 'target', value: 'http://a.com', raw: 'target://http://a.com' }
    ]);
    expect(parseRuleTail('redirect://https://b.com/x').operators[0].value).toBe('https://b.com/x');
    expect(parseRuleTail('garbage  resBody://ok').unrecognized.map((part) => part.text)).toContain('garbage');
    expect(parseRuleTail('unknown://x  resBody://ok').operators).toMatchObject([{ name: 'unknown' }, { name: 'resBody' }]);
    expect(parseOperators('x://1  resBody://ok', new Set(['x']))).toMatchObject([{ name: 'x' }, { name: 'resBody' }]);
  });

  it('compilePattern 区分五种模式并编译正则标志', () => {
    expect(compilePattern('a.com/v1/*')).toMatchObject({ patternType: 'exact', hostPart: 'a.com', pathPart: '/v1/*' });
    expect(compilePattern('*.a.com')).toMatchObject({ patternType: 'wildcard', hostPart: '*.a.com' });
    expect(compilePattern('/api/*')).toMatchObject({ patternType: 'path', pathPart: '/api/*' });
    expect(compilePattern('*').patternType).toBe('all');
    expect(compilePattern('/foo/i')).toMatchObject({ patternType: 'regexp', regex: /foo/i });
    expect(wildcardToRegExp('a*b').test('axxb')).toBe(true);
    expect(wildcardToRegExp('a*b').test('xa b')).toBe(false);
    expect(wildcardToRegExp('a*b', false).test('xxa bxx')).toBe(true);
  });

  it('parseReplaceExpression 处理转义斜杠并拒绝非法表达式', () => {
    expect(parseReplaceExpression('/a\\/b/g=x')).toMatchObject({ replacement: 'x' });
    expect(parseReplaceExpression('/a\\/b/g=x')?.regex.flags).toBe('g');
    expect(parseReplaceExpression('/foo/gi=bar')?.regex.source).toBe('foo');
    expect(parseReplaceExpression('foo=bar')?.replacement).toBe('bar');
    expect(parseReplaceExpression('/foo/g')).toBeUndefined();
    expect(parseReplaceExpression('/foo/qq=bar')).toBeUndefined();
    expect(parseReplaceExpression('[=bar')).toBeUndefined();
    expect(parseReplaceExpression('no-equals')).toBeUndefined();
  });
});

describe('校验器', () => {
  it('全部内置操作符均可出现在合法规则中', () => {
    const raw = 'a.com  target://127.0.0.1:8080  excludeFilter://*/skip  host://up.example  realIp://1.2.3.4  '
      + 'proxy://127.0.0.1:8888  method://GET  urlParams://a=1  reqHeaders://{"x":"1"}  '
      + 'resHeaders://{"y":"2"}  resCookies://{"t":"v"}  reqBody://hi  resBody://bye  '
      + 'reqReplace://a=b  resReplace://a=b  statusCode://201  redirect://https://b.com  '
      + 'cache://no-cache  disableCache://1  delay://1  file://./x.txt  log://hello  script://nope';
    const result = validateRules(raw);
    expect(result.ok).toBe(true);
    expect(result.issues).toEqual([]);
    expect(result.ruleCount).toBe(1);
    expect(result.valueNames).toEqual([]);
    expect(parseRules(raw).rules[0].operators).toHaveLength(22);
  });

  it('覆盖语法错误、未定义引用、非法正则、未闭合/重复值块与排序', () => {
    const raw = [
      'a.com  nope://1',
      'b.com  statusCode://abc  delay://x',
      'c.com  reqReplace://foo',
      'd.com  reqHeaders://{bad json}',
      '/missing-slash  log://x',
      '/[/  log://x',
      'bad{name}  log://x',
      'e.com  resBody://{undefinedRef}  log://{{escaped}} {"k":"v"}',
      '!f.com  log://disabled-only',
      '```dup',
      'one',
      '```',
      '```dup',
      'two',
      '```',
      '```open',
      'never closed'
    ].join('\n');
    const result = validateRules(raw);
    expect(result.ok).toBe(false);
    const messages = result.issues.map((issue) => issue.message);
    expect(messages.some((m) => m.includes('未知操作符「nope」'))).toBe(true);
    expect(messages.some((m) => m.includes('statusCode 的值必须是数字'))).toBe(true);
    expect(messages.some((m) => m.includes('delay 的值必须是数字'))).toBe(true);
    expect(messages.some((m) => m.includes('reqReplace 需要替换目标'))).toBe(true);
    expect(messages.some((m) => m.includes('reqHeaders 以 { 开头但不是合法 JSON'))).toBe(true);
    expect(messages.some((m) => m.includes('正则模式缺少结束的'))).toBe(true);
    expect(messages.some((m) => m.includes('正则无效'))).toBe(true);
    expect(messages.some((m) => m.includes('匹配模式不能包含'))).toBe(true);
    expect(messages.some((m) => m.includes('「undefinedRef」未定义'))).toBe(true);
    expect(messages.some((m) => m.includes('重复定义'))).toBe(true);
    expect(messages.some((m) => m.includes('没有闭合'))).toBe(true);
    expect(messages.some((m) => m.includes('只有匹配模式'))).toBe(false);
    expect(result.issues.some((issue) => issue.severity === 'error')).toBe(true);
    expect(result.issues.every((issue) => issue.messageEn && !/[\u4e00-\u9fff]/.test(issue.messageEn))).toBe(true);
    for (let i = 1; i < result.issues.length; i++) {
      const prev = result.issues[i - 1];
      const current = result.issues[i];
      expect(prev.line).toBeLessThanOrEqual(current.line);
      if (prev.line === current.line) expect(prev.column).toBeLessThanOrEqual(current.column);
    }
  });

  it('未识别片段与其内部的值引用都会被提示', () => {
    const result = validateRules('a.com  nonsense {ghost}  resBody://ok');
    expect(result.ok).toBe(false);
    const messages = result.issues.map((issue) => issue.message);
    expect(messages.some((m) => m.includes('无法识别的片段'))).toBe(true);
    expect(messages.some((m) => m.includes('「ghost」未定义'))).toBe(true);
  });

  it('extraOperators/extraValues 消除未知项；禁用行不产生无操作符警告', () => {
    const raw = 'a.com  x-extra://{provided}\n!b.com  log://off';
    const before = validateRules(raw);
    expect(before.ok).toBe(false);
    expect(before.issues.some((issue) => issue.message.includes('未知操作符「x-extra」'))).toBe(true);
    expect(before.issues.some((issue) => issue.message.includes('「provided」未定义'))).toBe(true);

    const after = validateRules(raw, ['x-extra'], ['provided']);
    expect(after.ok).toBe(true);
    expect(after.issues).toEqual([]);
    expect(after.valueNames).toContain('provided');
    expect(after.ruleCount).toBe(1);
  });

  it('extractValueRefs 忽略 {{}} 转义与 JSON 键；testPattern 复用运行时匹配', () => {
    expect(extractValueRefs('{a} {{b}} {"k":"v"} {c.d}')).toEqual(['a', 'c.d']);
    expect(testPattern('a.com/api/*', 'https://a.com/api/x')).toBe(true);
    expect(testPattern('a.com/api/*', 'https://a.com/other')).toBe(false);
    expect(testPattern('*.a.com', 'https://sub.a.com/')).toBe(true);
    expect(testPattern(String.raw`/\/api\/\d+/i`, 'https://a.com/API/12')).toBe(true);
    expect(testPattern('*', 'http://any.com/')).toBe(true);
    expect(testPattern('/broken', 'http://any.com/')).toBe(false);
  });
});

describe('插件注册表', () => {
  it('registerPlugin / applyPlugins 注入操作符与脚本钩子，unregisterPlugin 清理', async () => {
    const plugin: JProxyPlugin = {
      name: 'capability-plugin',
      version: '1.0.0',
      ui: { label: 'Capability', title: 'Capability plugin' },
      operators: [{
        name: 'x-capability',
        onRequest(value, api) { api.ctx.meta.pluginValue = value; }
      }],
      scripts: {
        'capability-plugin-hook': (_name, ctx) => { ctx.meta.pluginHook = true; }
      }
    };
    registeredPlugins.push(plugin.name);
    registerPlugin(plugin);
    expect(getPlugin(plugin.name)).toBe(plugin);
    expect(getPlugins()).toContain(plugin);

    const engine = new RuleEngine({ raw: 'a.com  x-capability://from-plugin  script://capability-plugin-hook' });
    applyPlugins(engine);
    expect(engine.operatorNames()).toContain('x-capability');
    const ctx = ctxFor();
    await engine.applyRequest(ctx);
    expect(ctx.meta.pluginValue).toBe('from-plugin');
    expect(ctx.meta.pluginHook).toBe(true);

    unregisterPlugin(plugin.name);
    expect(getPlugin(plugin.name)).toBeUndefined();
    expect(getPlugins()).not.toContain(plugin);
  });
});

describe('规则能力端到端（HTTP 正向代理）', () => {
  let target: http.Server | undefined;
  let proxy: Awaited<ReturnType<typeof startForwardProxy>> | undefined;
  let targetPort = 0;
  let seen: { method: string; url: string; headers: http.IncomingHttpHeaders; body: string } | undefined;

  afterEach(async () => {
    await proxy?.close();
    proxy = undefined;
    if (target) await new Promise<void>((resolve) => target!.close(() => resolve()));
    target = undefined;
  });

  function request(port: number, method: string, url: string, body = ''): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
    return new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, method, path: url, headers: { host: `127.0.0.1:${targetPort}`, 'content-length': Buffer.byteLength(body) } }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => resolve({ status: res.statusCode || 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
      });
      req.on('error', reject);
      req.end(body);
    });
  }

  it('请求改写送达上游，响应改写送达客户端', async () => {
    target = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        seen = { method: req.method || '', url: req.url || '', headers: req.headers, body: Buffer.concat(chunks).toString('utf8') };
        res.writeHead(200, { 'content-type': 'text/plain', 'content-encoding': 'gzip', 'x-source': 'target' });
        res.end('original response');
      });
    });
    await new Promise<void>((resolve) => target!.listen(0, '127.0.0.1', resolve));
    targetPort = (target.address() as AddressInfo).port;

    proxy = await startForwardProxy({
      port: 0,
      mitm: false,
      rules: [
        '127.0.0.1  method://post  reqHeaders://{"x-req":"yes"}  host://echo.test  '
        + 'realIp://203.0.113.7  urlParams://added=1  reqBody://new-body',
        '127.0.0.1  resBody://replaced  resHeaders://{"x-res":"yes"}  statusCode://202  cache://max-age=30'
      ].join('\n')
    });

    const result = await request(proxy.listeningPort, 'GET', `http://127.0.0.1:${targetPort}/echo`, 'old-body');
    expect(result.status).toBe(202);
    expect(result.body).toBe('replaced');
    expect(result.headers['x-res']).toBe('yes');
    expect(result.headers['cache-control']).toBe('max-age=30');
    expect(result.headers['content-encoding']).toBeUndefined();
    expect(seen).toMatchObject({ method: 'POST', url: '/echo?added=1', body: 'new-body' });
    expect(seen!.headers.host).toBe('echo.test');
    expect(seen!.headers['x-req']).toBe('yes');
    expect(seen!.headers['x-forwarded-for']).toBe('203.0.113.7');
  });

  it('file 规则直接返回本地文件，请求不到达上游', async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'jproxy-e2e-'));
    const file = path.join(tempDir, 'answer.json');
    await fs.writeFile(file, '{"from":"file"}');

    target = http.createServer((_req, res) => { res.writeHead(200, { 'x-source': 'target' }); res.end('should not be reached'); });
    await new Promise<void>((resolve) => target!.listen(0, '127.0.0.1', resolve));
    targetPort = (target.address() as AddressInfo).port;

    proxy = await startForwardProxy({ port: 0, mitm: false, rules: `127.0.0.1  file://${file}` });
    const result = await request(proxy.listeningPort, 'GET', `http://127.0.0.1:${targetPort}/`);
    expect(result.status).toBe(200);
    expect(result.body).toBe('{"from":"file"}');
    expect(result.headers['content-type']).toBe('application/json; charset=utf-8');
    expect(result.headers['x-source']).toBeUndefined();
  });
});
