/**
 * 内置操作符集合。每个操作符是一个可注册的纯逻辑单元，
 * 第三方可通过 registerOperator 覆盖或新增，无需改动代理核心。
 * @module rules/operators
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Operator, OperatorApi, ScriptHandler } from '../types';
import { lowerHeaders, mimeOf, parseHeaderText } from '../core/util';
import { TARGET_OPERATOR } from './parser';

/** script:// 的全局处理器注册表 */
const scriptHandlers = new Map<string, ScriptHandler>();

export function registerScriptHandler(name: string, handler: ScriptHandler): void {
  scriptHandlers.set(name, handler);
}

export function unregisterScriptHandler(name: string): void {
  scriptHandlers.delete(name);
}

export function getScriptHandler(name: string): ScriptHandler | undefined {
  return scriptHandlers.get(name);
}

/** 解析 /regex/flags=replacement 形式，兼容 regex=replacement */
export function parseReplaceExpression(input: string): { regex: RegExp; replacement: string } | undefined {
  const text = input.trim();
  if (text.startsWith('/')) {
    let i = 1;
    while (i < text.length) {
      if (text[i] === '\\') {
        i += 2;
        continue;
      }
      if (text[i] === '/') break;
      i++;
    }
    if (i >= text.length) return undefined;
    const source = text.slice(1, i);
    const eq = text.indexOf('=', i + 1);
    if (eq === -1) return undefined;
    const flags = text.slice(i + 1, eq);
    const replacement = text.slice(eq + 1);
    try {
      return { regex: new RegExp(source, flags), replacement };
    } catch {
      return undefined;
    }
  }
  const eq = text.indexOf('=');
  if (eq === -1) return undefined;
  try {
    return { regex: new RegExp(text.slice(0, eq)), replacement: text.slice(eq + 1) };
  } catch {
    return undefined;
  }
}

function withHeaders(api: OperatorApi, raw: string): Record<string, string> {
  const headers = parseHeaderText(api.resolve(raw));
  return lowerHeaders(headers);
}

function expandHome(input: string): string {
  if (input === '~') return os.homedir();
  if (input.startsWith('~/')) return path.join(os.homedir(), input.slice(2));
  return input;
}

/**
 * 把裸地址 / URL 目标转成上游 URL。目标未带路径时沿用原请求路径，
 * 这样 `api.example.com/v1/x  127.0.0.1:8080` 会打到 `http://127.0.0.1:8080/v1/x`。
 */
export function resolveTargetUrl(raw: string, originalUrl: string): URL | undefined {
  const text = raw.trim();
  if (!text) return undefined;
  try {
    const target = /^[A-Za-z][\w+.-]*:\/\//.test(text) ? new URL(text) : new URL(`http://${text}`);
    if (target.pathname === '/') {
      const original = new URL(originalUrl);
      target.pathname = original.pathname;
      target.search = original.search;
    }
    return target;
  } catch {
    return undefined;
  }
}

/** 内置操作符。返回新数组，便于插件做副本修改。 */
export function createBuiltinOperators(): Operator[] {
  const setReqHeader: Operator = {
    name: 'reqHeaders',
    description: '改写发往上游的请求头（JSON 或 Key: value 文本）',
    onRequest(value, api) {
      Object.assign(api.ctx.reqHeaders, withHeaders(api, value));
    }
  };

  const setResHeader: Operator = {
    name: 'resHeaders',
    description: '改写返回客户端的响应头',
    onResponse(value, api) {
      Object.assign(api.ctx.resHeaders, withHeaders(api, value));
    }
  };

  const setResCookies: Operator = {
    name: 'resCookies',
    description: '写入 Set-Cookie（兼容 whistle 写法，支持 {valueName}）',
    onResponse(value, api) {
      const text = api.resolve(value).trim();
      if (!text) return;
      let cookies: string[];
      if (text.startsWith('{')) {
        try {
          const parsed = JSON.parse(text) as Record<string, unknown>;
          cookies = Object.entries(parsed).map(([name, item]) => `${name}=${String(item)}`);
        } catch {
          cookies = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
        }
      } else {
        cookies = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
      }
      if (!cookies.length) return;
      api.ctx.resHeaders['set-cookie'] = cookies.join(', ');
    }
  };

  const proxy: Operator = {
    name: 'proxy',
    description: '把请求转发到另一台上游代理',
    onRequest(value, api) {
      api.ctx.upstreamProxy = api.resolve(value);
    }
  };

  const target: Operator = {
    name: TARGET_OPERATOR,
    description: '把请求转发到指定上游目标（裸地址等价于 host:port）',
    onRequest(value, api) {
      const url = resolveTargetUrl(api.resolve(value), api.ctx.url);
      if (url) api.ctx.upstreamUrl = url.toString();
      else api.log(`invalid target: ${value}`);
    }
  };

  // 实际过滤在 RuleEngine 中按规则整体判断，这里保留注册以便解析/校验通过
  const excludeFilter: Operator = {
    name: 'excludeFilter',
    description: '命中该过滤模式时跳过整条规则（whistle 兼容）'
  };

  const host: Operator = {
    name: 'host',
    description: '改写 Host 请求头（whistle 兼容）',
    onRequest(value, api) {
      api.ctx.reqHeaders.host = api.resolve(value);
    }
  };

  const realIp: Operator = {
    name: 'realIp',
    description: '设置 X-Forwarded-For / X-Real-IP',
    onRequest(value, api) {
      const ip = api.resolve(value);
      api.ctx.reqHeaders['x-forwarded-for'] = ip;
      api.ctx.reqHeaders['x-real-ip'] = ip;
    }
  };

  const method: Operator = {
    name: 'method',
    description: '改写 HTTP 方法',
    onRequest(value, api) {
      const next = api.resolve(value).toUpperCase();
      if (next) api.ctx.method = next;
    }
  };

  const urlParams: Operator = {
    name: 'urlParams',
    description: '追加查询参数，例如 a=1&b=2',
    onRequest(value, api) {
      const params = api.resolve(value).replace(/^\?/, '');
      if (!params) return;
      try {
        const url = new URL(api.ctx.url);
        url.search += `${url.search ? '&' : '?'}${params}`;
        api.ctx.url = url.toString();
        api.ctx.path = `${url.pathname}${url.search}`;
        api.ctx.upstreamUrl = api.ctx.url;
      } catch {
        api.log(`urlParams failed: ${api.ctx.url}`);
      }
    }
  };

  const reqBody: Operator = {
    name: 'reqBody',
    description: '替换请求体',
    onRequest(value, api) {
      api.ctx.reqBody = Buffer.from(api.resolve(value), 'utf8');
    }
  };

  const resBody: Operator = {
    name: 'resBody',
    description: '替换响应体',
    onResponse(value, api) {
      api.ctx.resBody = Buffer.from(api.resolve(value), 'utf8');
      // 替换后的文本与上游压缩编码不再匹配
      delete api.ctx.resHeaders['content-encoding'];
      delete api.ctx.resHeaders['content-length'];
    }
  };

  const reqReplace: Operator = {
    name: 'reqReplace',
    description: '正则替换请求体，格式 /regex/flags=replacement',
    onRequest(value, api) {
      if (!api.ctx.reqBody) return;
      const expr = parseReplaceExpression(api.resolve(value));
      if (!expr) return api.log(`invalid reqReplace: ${value}`);
      api.ctx.reqBody = Buffer.from(api.ctx.reqBody.toString('utf8').replace(expr.regex, expr.replacement), 'utf8');
    }
  };

  const resReplace: Operator = {
    name: 'resReplace',
    description: '正则替换响应体，格式 /regex/flags=replacement',
    onResponse(value, api) {
      if (!api.ctx.resBody) return;
      const expr = parseReplaceExpression(api.resolve(value));
      if (!expr) return api.log(`invalid resReplace: ${value}`);
      api.ctx.resBody = Buffer.from(api.ctx.resBody.toString('utf8').replace(expr.regex, expr.replacement), 'utf8');
      delete api.ctx.resHeaders['content-encoding'];
      delete api.ctx.resHeaders['content-length'];
    }
  };

  const statusCode: Operator = {
    name: 'statusCode',
    description: '改写响应状态码',
    onResponse(value, api) {
      const code = Number(/^\d{3}/.exec(api.resolve(value))?.[0]);
      if (code >= 100 && code <= 599) api.ctx.statusCode = code;
    }
  };

  const redirect: Operator = {
    name: 'redirect',
    description: '直接返回重定向，不再访问上游',
    onRequest(value, api) {
      const resolved = api.resolve(value).trim();
      const match = /^(\d{3})\s+(.*)$/.exec(resolved);
      const status = match ? Number(match[1]) : 302;
      const location = match ? match[2] : resolved;
      if (status < 300 || status > 399) {
        return api.log(`redirect status must be 3xx, got ${status}`);
      }
      api.ctx.shortCircuit = {
        statusCode: status,
        headers: { location, 'content-type': 'text/plain; charset=utf-8', 'content-length': '0' },
        body: Buffer.from('')
      };
    }
  };

  const cache: Operator = {
    name: 'cache',
    description: '设置 Cache-Control',
    onResponse(value, api) {
      api.ctx.resHeaders['cache-control'] = api.resolve(value);
    }
  };

  const disableCache: Operator = {
    name: 'disableCache',
    description: '禁用缓存（等价 cache://no-store）',
    onResponse(_value, api) {
      api.ctx.resHeaders['cache-control'] = 'no-store, no-cache, must-revalidate';
      api.ctx.resHeaders.pragma = 'no-cache';
      api.ctx.resHeaders.expires = '0';
    }
  };

  const delay: Operator = {
    name: 'delay',
    description: '延迟响应（毫秒）',
    async onResponse(value, api) {
      const ms = Math.min(60000, Math.max(0, Number.parseInt(api.resolve(value), 10) || 0));
      if (ms > 0) await new Promise((resolve) => setTimeout(resolve, ms));
    }
  };

  const file: Operator = {
    name: 'file',
    description: '用本地文件内容作为响应（直接返回）',
    async onRequest(value, api) {
      const file = expandHome(api.resolve(value).trim());
      try {
        const body = await fs.readFile(file);
        api.ctx.shortCircuit = {
          statusCode: 200,
          headers: { 'content-type': mimeOf(file) },
          body
        };
      } catch (err) {
        api.ctx.shortCircuit = {
          statusCode: 404,
          headers: { 'content-type': 'text/plain; charset=utf-8' },
          body: Buffer.from(`file not found: ${file}`)
        };
        api.log(`file operator failed: ${(err as Error).message}`);
      }
    }
  };

  const log: Operator = {
    name: 'log',
    description: '把内容写入抓包日志',
    onRequest(value, api) {
      const logs = (api.ctx.meta.logs as string[] | undefined) || [];
      logs.push(api.resolve(value));
      api.ctx.meta.logs = logs;
      api.log(`[${api.ctx.id}] ${api.resolve(value)}`);
    }
  };

  const script: Operator = {
    name: 'script',
    description: '调用通过 registerScriptHandler 注册的脚本钩子',
    async onRequest(value, api) {
      const name = api.resolve(value).trim();
      const handler = getScriptHandler(name);
      if (handler) await handler(name, api.ctx);
      else api.log(`script handler not found: ${name}`);
    }
  };

  return [
    setReqHeader,
    setResHeader,
    setResCookies,
    proxy,
    target,
    excludeFilter,
    host,
    realIp,
    method,
    urlParams,
    reqBody,
    resBody,
    reqReplace,
    resReplace,
    statusCode,
    redirect,
    cache,
    disableCache,
    delay,
    file,
    log,
    script
  ];
}
