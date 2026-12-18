/**
 * 操作符参考表：供管理界面速查、编辑器自动补全与悬停提示使用。
 * 与 operators.ts 的内置操作符一一对应。
 * @module rules/reference
 */

import { BUILTIN_OPERATORS } from '../core/constants';

export interface OperatorReference {
  name: string;
  description: string;
  descriptionEn: string;
  syntax: string;
  syntaxEn: string;
  example: string;
  phase: 'request' | 'response' | 'both';
}

/** 英文说明，与 REFERENCE 的中文字段一一对应 */
const EN: Record<string, { description: string; syntax?: string }> = {
  host: { description: 'Rewrite the upstream Host header' },
  realIp: { description: 'Set X-Forwarded-For and X-Real-IP' },
  proxy: { description: 'Forward the request to another upstream HTTP proxy' },
  target: { description: 'Forward to an upstream target; bare host:port is accepted', syntax: 'target://host:port or http://host:port' },
  excludeFilter: { description: 'Skip the whole rule when the URL matches the pattern', syntax: 'excludeFilter://*/path/*' },
  resCookies: { description: 'Write Set-Cookie on the response', syntax: 'resCookies://{"name":"value"} or {valueName}' },
  method: { description: 'Rewrite the request method' },
  urlParams: { description: 'Append query parameters' },
  reqHeaders: { description: 'Rewrite request headers; JSON or key: value text' },
  resHeaders: { description: 'Rewrite response headers; JSON or key: value text' },
  reqBody: { description: 'Replace the request body', syntax: 'reqBody://text or {valueName}' },
  resBody: { description: 'Replace the response body', syntax: 'resBody://text or {valueName}' },
  reqReplace: { description: 'Regex-replace the request body' },
  resReplace: { description: 'Regex-replace the response body' },
  statusCode: { description: 'Rewrite the response status code' },
  redirect: { description: 'Return a 3xx redirect without contacting upstream' },
  cache: { description: 'Set the Cache-Control response header' },
  disableCache: { description: 'Disable caching (same as cache://no-store)' },
  delay: { description: 'Delay the response to simulate a slow network (ms, max 60000)', syntax: 'delay://ms' },
  file: { description: 'Respond directly with a local file', syntax: 'file://path or ~/path' },
  log: { description: 'Log text to console and capture record' },
  script: { description: 'Call a script hook registered by a plugin' }
};

const REFERENCE: Record<string, Omit<OperatorReference, 'name' | 'descriptionEn' | 'syntaxEn'>> = {
  target: {
    description: '把请求转发到上游目标；可直接写裸地址，等价 target://host:port',
    syntax: 'target://host:port 或 http://host:port',
    example: 'target://127.0.0.1:8080',
    phase: 'request'
  },
  excludeFilter: {
    description: 'URL 命中该模式时跳过整条规则（whistle 兼容）',
    syntax: 'excludeFilter://*/path/*',
    example: 'excludeFilter://*/zzt/fcgi',
    phase: 'both'
  },
  host: {
    description: '改写发往上游的 Host 头',
    syntax: 'host://hostname[:port]',
    example: 'host://internal.example.com:8080',
    phase: 'request'
  },
  realIp: {
    description: '设置 X-Forwarded-For 与 X-Real-IP',
    syntax: 'realIp://ip',
    example: 'realIp://10.0.0.8',
    phase: 'request'
  },
  proxy: {
    description: '把请求转发到另一台上游 HTTP 代理',
    syntax: 'proxy://host:port',
    example: 'proxy://127.0.0.1:8888',
    phase: 'request'
  },
  method: {
    description: '改写请求方法',
    syntax: 'method://VERB',
    example: 'method://POST',
    phase: 'request'
  },
  urlParams: {
    description: '追加查询参数',
    syntax: 'urlParams://a=1&b=2',
    example: 'urlParams://debug=1',
    phase: 'request'
  },
  reqHeaders: {
    description: '改写请求头；支持 JSON 或 key: value 文本',
    syntax: 'reqHeaders://{"k":"v"}',
    example: 'reqHeaders://{"Authorization":"Bearer test"}',
    phase: 'request'
  },
  resCookies: {
    description: '写入响应 Cookie（兼容 whistle 的 resCookies）',
    syntax: 'resCookies://{"name":"value"} 或 {valueName}',
    example: 'resCookies://{"token":"abc"}',
    phase: 'response'
  },
  resHeaders: {
    description: '改写响应头；支持 JSON 或 key: value 文本',
    syntax: 'resHeaders://{"k":"v"}',
    example: 'resHeaders://{"Access-Control-Allow-Origin":"*"}',
    phase: 'response'
  },
  reqBody: {
    description: '替换请求体',
    syntax: 'reqBody://text 或 {valueName}',
    example: 'reqBody://{loginPayload}',
    phase: 'request'
  },
  resBody: {
    description: '替换响应体',
    syntax: 'resBody://text 或 {valueName}',
    example: 'resBody://{"ok":true}',
    phase: 'response'
  },
  reqReplace: {
    description: '正则替换请求体',
    syntax: 'reqReplace:///regex/flags=replacement',
    example: 'reqReplace:///"debug":false/="debug":true/',
    phase: 'request'
  },
  resReplace: {
    description: '正则替换响应体',
    syntax: 'resReplace:///regex/flags=replacement',
    example: 'resReplace:///"version":"[\d.]+"/"version":"9.9.9"/',
    phase: 'response'
  },
  statusCode: {
    description: '改写响应状态码',
    syntax: 'statusCode://200',
    example: 'statusCode://503',
    phase: 'response'
  },
  redirect: {
    description: '不访问上游，直接返回 3xx 跳转',
    syntax: 'redirect://[30x] url',
    example: 'redirect://301 https://new.example.com/',
    phase: 'request'
  },
  cache: {
    description: '设置 Cache-Control 响应头',
    syntax: 'cache://value',
    example: 'cache://max-age=3600',
    phase: 'response'
  },
  disableCache: {
    description: '禁用缓存（等价 cache://no-store）',
    syntax: 'disableCache://',
    example: 'disableCache://',
    phase: 'response'
  },
  delay: {
    description: '延迟响应，模拟弱网（毫秒，上限 60000）',
    syntax: 'delay://ms',
    example: 'delay://3000',
    phase: 'response'
  },
  file: {
    description: '用本地文件内容直接响应',
    syntax: 'file://path 或 ~/path',
    example: 'file://~/mock/user.json',
    phase: 'request'
  },
  log: {
    description: '输出内容到控制台并写入抓包日志',
    syntax: 'log://text',
    example: 'log://hit api rule',
    phase: 'request'
  },
  script: {
    description: '调用插件注册的脚本钩子',
    syntax: 'script://handlerName',
    example: 'script://injectTrace',
    phase: 'request'
  }
};

/** 完整的内置操作符参考列表（保持 constants 中的顺序） */
export function getOperatorReference(): OperatorReference[] {
  return BUILTIN_OPERATORS.map((name) => {
    const ref = REFERENCE[name] || {
      description: '',
      syntax: `${name}://value`,
      example: `${name}://value`,
      phase: 'both' as const
    };
    const en = EN[name] || { description: ref.description, syntax: ref.syntax };
    return {
      name,
      ...ref,
      descriptionEn: en.description,
      syntaxEn: en.syntax || ref.syntax
    };
  });
}

/** 查找单个操作符说明 */
export function describeOperator(name: string): OperatorReference | undefined {
  const reference = getOperatorReference().find((item) => item.name === name);
  return reference;
}

/**
 * 生成默认规则文件的简短注释模板（完整参考见控制台/插件的「文档」页）。
 * 全部为注释行，不会启用任何规则。
 */
export function defaultRulesComment(locale: 'zh-CN' | 'en-US' = 'zh-CN'): string {
  if (locale === 'en-US') {
    return [
      '# jProxy rules: pattern  operator://value  operator://value',
      '# See the "Docs" page for all operators; remove the leading "# " to enable an example',
      '#',
      '# Exact host + rewrite response headers',
      '# api.example.com  resHeaders://{"x-mock":"true"}',
      '#',
      '# Wildcard + value block (put the block at end of file)',
      '# *.example.com/api/*  resBody://{mockJson}',
      '# ```mockJson',
      '# {"ok":true}',
      '# ```',
      '#',
      '# Disable: !prefix    Group: @name    Regexp pattern: /regexp/flags',
      ''
    ].join('\n');
  }
  return [
    '# jProxy 规则： 匹配模式  操作符://值  操作符://值',
    '# 完整操作符与语法见左侧「文档」页；取消行首 # 即可启用示例',
    '#',
    '# 域名精确匹配 + 改写响应头',
    '# api.example.com  resHeaders://{"x-mock":"true"}',
    '#',
    '# 通配符 + 值块引用（值块写在文件末尾）',
    '# *.example.com/api/*  resBody://{mockJson}',
    '# ```mockJson',
    '# {"ok":true}',
    '# ```',
    '#',
    '# 禁用规则：!前缀    分组：@name    正则模式：/regexp/flags',
    ''
  ].join('\n');
}
