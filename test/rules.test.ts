import { describe, it, expect } from 'vitest';
import { parseRules, matchRules, RuleEngine, createRequestContext, parseReplaceExpression, defaultRulesComment, validateRules, getOperatorReference } from '../src/index';
import { BUILTIN_OPERATORS } from '../src/core/constants';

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

describe('redirect 操作符', () => {
  it('返回 3xx + location + content-length:0，且不访问上游', async () => {
    const engine = new RuleEngine({ raw: 'old.example.com/*  redirect://https://new.example.com/moved' });
    const ctx = createRequestContext({ method: 'GET', url: 'https://old.example.com/page', reqHeaders: {} });
    await engine.applyRequest(ctx);
    expect(ctx.shortCircuit).toBeDefined();
    expect(ctx.shortCircuit!.statusCode).toBe(302);
    expect(ctx.shortCircuit!.headers.location).toBe('https://new.example.com/moved');
    expect(ctx.shortCircuit!.headers['content-length']).toBe('0');
    expect(ctx.shortCircuit!.body.length).toBe(0);
  });

  it('支持 301 前缀写法；非 3xx 状态码被拒绝', async () => {
    const engine = new RuleEngine({ raw: 'a.com  redirect://301 https://a.com/x\nb.com  redirect://404 https://a.com/y' });
    const ctxA = createRequestContext({ method: 'GET', url: 'https://a.com/', reqHeaders: {} });
    await engine.applyRequest(ctxA);
    expect(ctxA.shortCircuit?.statusCode).toBe(301);

    const ctxB = createRequestContext({ method: 'GET', url: 'https://b.com/', reqHeaders: {} });
    await engine.applyRequest(ctxB);
    expect(ctxB.shortCircuit).toBeUndefined();
  });
});

describe('defaultRulesComment 默认规则模板', () => {
  it('简短且每一行都是注释，提示去文档页看完整参考', () => {
    const template = defaultRulesComment();
    const lines = template.split('\n').filter((line) => line.trim());
    expect(lines.every((line) => line.trim().startsWith('#'))).toBe(true);
    expect(lines.length).toBeLessThan(15);
    expect(template).toContain('文档');
    expect(template).toContain('resHeaders://');
    expect(template).toContain('resBody://{mockJson}');
    expect(template).toContain('```mockJson');
  });

  it('模板解析后无规则、无值块，校验通过', () => {
    const template = defaultRulesComment();
    const set = parseRules(template);
    expect(set.rules).toHaveLength(0);
    expect(Object.keys(set.values)).toHaveLength(0);
    const validation = validateRules(template);
    expect(validation.ok).toBe(true);
    expect(validation.issues).toEqual([]);
  });

  it('取消注释任一示例行后成为合法规则', () => {
    const template = defaultRulesComment();
    const exampleLine = template.split('\n').find((line) => line.startsWith('# api.example.com  resHeaders://'))!;
    const raw = exampleLine.replace(/^# /, '');
    expect(parseRules(raw).rules).toHaveLength(1);
    expect(validateRules(raw).ok).toBe(true);
  });
});

describe('双语支持', () => {
  it('默认规则模板可生成中英文，英文模板不含中文', () => {
    const zh = defaultRulesComment('zh-CN');
    const en = defaultRulesComment('en-US');
    expect(zh).toContain('jProxy 规则');
    expect(en).toContain('jProxy rules');
    expect(en).not.toMatch(/[\u4e00-\u9fff]/);
    expect(validateRules(en).ok).toBe(true);
  });

  it('所有操作符都带英文说明与语法', () => {
    const refs = getOperatorReference();
    expect(refs).toHaveLength(BUILTIN_OPERATORS.length);
    for (const ref of refs) {
      expect(ref.descriptionEn).toBeTruthy();
      expect(ref.syntaxEn).toBeTruthy();
      expect(ref.descriptionEn).not.toMatch(/[\u4e00-\u9fff]/);
    }
  });

  it('校验问题都带英文消息', () => {
    const result = validateRules('a.com  nope://1\nb.com  statusCode://abc');
    expect(result.issues.length).toBeGreaterThan(1);
    for (const issue of result.issues) {
      expect(issue.messageEn).toBeTruthy();
      expect(issue.messageEn).not.toMatch(/[\u4e00-\u9fff]/);
    }
    expect(result.issues.some((issue) => issue.messageEn.includes('Unknown operator'))).toBe(true);
  });
});
