import { describe, it, expect } from 'vitest';
import { parseRules, matchRules, RuleEngine, createRequestContext, parseReplaceExpression } from '../src/index';

describe('规则解析', () => {
  it('解析注释、禁用行、分组与 operator', () => {
    const set = parseRules(`# 注释
@group1
!disabled.example.com  statusCode://500
*.test.com/api/*  resBody://hello  resHeaders://{"x-a":"1"}`);
    expect(set.rules).toHaveLength(2);
    expect(set.rules[0].enabled).toBe(false);
    expect(set.rules[0].group).toBe('group1');
    expect(set.rules[1].operators.map((op) => op.name)).toEqual(['resBody', 'resHeaders']);
    expect(set.rules[1].operators[0].value).toBe('hello');
  });

  it('解析 ```name 值块', () => {
    const set = parseRules(`example.com  resBody://{mock}
\`\`\`mock
line1
line2
\`\`\``);
    expect(set.values.mock).toBe('line1\nline2');
    expect(set.rules[0].operators[0].value).toBe('{mock}');
  });

  it('匹配模式：精确 / 通配 / 正则 / 路径', () => {
    const set = parseRules(`a.example.com  log://exact
*.example.com  log://wildcard
/\\/api\\/v\\d+/  log://regex
/other/*  log://path
*  log://all`);
    const hit = (url: string) => matchRules(set.rules, url).map((rule) => rule.operators[0].value);
    expect(hit('https://a.example.com/x')).toContain('exact');
    expect(hit('https://b.example.com/x')).toContain('wildcard');
    expect(hit('https://c.com/api/v1/users')).toContain('regex');
    expect(hit('https://c.com/other/1')).toContain('path');
    expect(hit('https://any.com/')).toContain('all');
    // 精确规则优先级最高
    expect(hit('https://a.example.com/x')[0]).toBe('exact');
  });

  it('解析替换表达式', () => {
    expect(parseReplaceExpression('/foo/gi=bar')?.replacement).toBe('bar');
    expect(parseReplaceExpression('/foo/gi=bar')?.regex.flags).toBe('gi');
    expect(parseReplaceExpression('foo=bar')?.regex.source).toBe('foo');
  });
});

describe('规则引擎', () => {
  it('按阶段执行请求/响应操作符并解析值引用', async () => {
    const engine = new RuleEngine({
      raw: `example.com  reqHeaders://{"x-token":"abc"}  resBody://{mock}  statusCode://201
\`\`\`mock
mocked body
\`\`\``
    });
    const ctx = createRequestContext({
      method: 'GET',
      url: 'https://example.com/a',
      reqHeaders: { host: 'example.com' }
    });
    await engine.applyRequest(ctx);
    expect(ctx.reqHeaders['x-token']).toBe('abc');
    ctx.resBody = Buffer.from('original');
    await engine.applyResponse(ctx);
    expect(ctx.resBody?.toString()).toBe('mocked body');
    expect(ctx.statusCode).toBe(201);
  });

  it('redirect / file 操作符产生直接响应', async () => {
    const engine = new RuleEngine({ raw: 'a.com  redirect://https://b.com/x' });
    const ctx = createRequestContext({ method: 'GET', url: 'http://a.com/', reqHeaders: {} });
    await engine.applyRequest(ctx);
    expect(ctx.shortCircuit?.statusCode).toBe(302);
    expect(ctx.shortCircuit?.headers.location).toBe('https://b.com/x');
  });

  it('插件可注册自定义操作符', async () => {
    const engine = new RuleEngine({ raw: 'a.com  x-custom://value' });
    engine.registerOperator({
      name: 'x-custom',
      onRequest(value, api) {
        api.ctx.meta.custom = value;
      }
    });
    const ctx = createRequestContext({ method: 'GET', url: 'http://a.com/', reqHeaders: {} });
    await engine.applyRequest(ctx);
    expect(ctx.meta.custom).toBe('value');
  });
});
