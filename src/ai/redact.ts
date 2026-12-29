/**
 * 抓包数据脱敏：供 AI 工具、HAR 导出与日志共享使用，避免泄露凭据与个人身份信息。
 * 默认白名单式保留请求结构，仅替换敏感头、敏感查询参数与敏感字段的值。
 * @module ai/redact
 */

export const REDACTED = '[REDACTED]';

/** 大小写不敏感匹配的敏感请求/响应头 */
export const SENSITIVE_HEADERS = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'set-cookie',
  'x-jproxy-token',
  'x-api-key',
  'api-key',
  'x-auth-token',
  'x-access-token',
  'x-csrf-token',
  'x-session-token',
  'x-amz-security-token',
  'x-bce-security-token',
  'x-wechat-key',
  'x-a8key'
]);

/** URL 查询参数中的敏感键 */
export const SENSITIVE_QUERY_KEYS = new Set([
  'token',
  'access_token',
  'refresh_token',
  'id_token',
  'login_id',
  'biz_token',
  'account_id',
  'password',
  'passwd',
  'pwd',
  'secret',
  'secret_key',
  'api_key',
  'apikey',
  'appsecret',
  'newticket',
  'ticket',
  'a8key',
  'skey',
  'session',
  'sessionid',
  'session_id',
  'signature',
  'sign',
  'auth',
  'authorization',
  'openid',
  'unionid',
  'code'
]);

/** JSON / 表单正文中的敏感键 */
export const SENSITIVE_BODY_KEYS = new Set([
  ...SENSITIVE_QUERY_KEYS,
  'uid',
  'userid',
  'user_id',
  'nickname',
  'nick_name',
  'realname',
  'real_name',
  'idcard',
  'id_card',
  'mobile',
  'phone',
  'email',
  'address',
  'bank_card',
  'card_no',
  'private_key',
  'credential',
  'credentials'
]);

function isSensitiveKey(key: string, set: Set<string>): boolean {
  const lower = key.toLowerCase();
  const normalized = lower.replace(/[-.\s]/g, '_');
  for (const entry of set) {
    if (entry === lower || entry === normalized) return true;
  }
  return false;
}

/** 对 URL 中的 userinfo 与敏感 query 值脱敏；非法 URL 走保守的字符串替换 */
export function redactUrl(url: string): string {
  if (!url) return url;
  try {
    const parsed = new URL(url);
    if (parsed.username || parsed.password) {
      parsed.username = REDACTED;
      parsed.password = REDACTED;
    }
    for (const key of Array.from(parsed.searchParams.keys())) {
      if (isSensitiveKey(key, SENSITIVE_QUERY_KEYS)) parsed.searchParams.set(key, REDACTED);
    }
    return parsed.toString().replace(/%5BREDACTED%5D/gi, REDACTED);
  } catch {
    return redactInlineSecrets(url);
  }
}

/** 对 headers 对象脱敏（不修改入参） */
export function redactHeaders<T extends Record<string, unknown>>(headers: T): T {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(headers)) {
    result[key] = isSensitiveKey(key, SENSITIVE_HEADERS) ? REDACTED : value;
  }
  return result as T;
}

/** 递归脱敏 JSON 值（含嵌套的 JSON 字符串），depth 限制嵌套解析层数 */
export function redactJsonValue(value: unknown, key?: string, depth = 0): unknown {
  if (key && value !== null && value !== undefined && isSensitiveKey(key, SENSITIVE_BODY_KEYS)) return REDACTED;
  if (Array.isArray(value)) return value.map((item) => redactJsonValue(item, undefined, depth));
  if (value && typeof value === 'object') {
    const result: Record<string, unknown> = {};
    for (const [childKey, childValue] of Object.entries(value as Record<string, unknown>)) {
      result[childKey] = redactJsonValue(childValue, childKey, depth);
    }
    return result;
  }
  if (typeof value === 'string' && depth < 3) {
    const trimmed = value.trim();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        const nested: unknown = JSON.parse(value);
        if (nested && typeof nested === 'object') {
          return JSON.stringify(redactJsonValue(nested, undefined, depth + 1));
        }
      } catch {
        /* 普通字符串 */
      }
    }
  }
  return value;
}

/** 对非 JSON 文本中的 `key=value` / `key: value` 敏感片段做行内替换 */
export function redactInlineSecrets(text: string): string {
  // 长键优先，且在键前禁止紧邻字母/数字/下划线，避免 status_code 被 code 误伤。
  const keys = Array.from(SENSITIVE_BODY_KEYS).sort((a, b) => b.length - a.length).join('|');
  const pattern = new RegExp(
    `((?<![A-Za-z0-9_])(?:${keys})[\\s"']*[:=][\\s"']*)` +
    `(?:(?:bearer|basic|digest|token|api[-_]?key)\\s+)?([^&;\\s"',}\\r\\n]+)`,
    'gi'
  );
  return text.replace(pattern, `$1${REDACTED}`);
}

/** 对请求/响应正文脱敏：JSON 结构化递归（含双重编码字符串），其余文本行内替换 */
export function redactBodyText(text: unknown, contentType = ''): unknown {
  if (typeof text !== 'string' || !text) return text;
  const trimmed = text.trim();
  const looksJson = /json/i.test(contentType)
    || trimmed.startsWith('{') || trimmed.startsWith('[') || trimmed.startsWith('"');
  if (looksJson) {
    try {
      let parsed: unknown = JSON.parse(text);
      for (let depth = 0; depth < 3 && typeof parsed === 'string'; depth++) {
        try {
          parsed = JSON.parse(parsed);
        } catch {
          break;
        }
      }
      return JSON.stringify(redactJsonValue(parsed));
    } catch {
      /* 非合法 JSON，退回行内替换 */
    }
  }
  return redactInlineSecrets(text);
}

/** 对抓包摘要脱敏（url、upstreamUrl 与 path） */
export function redactCaptureSummary<T extends object>(summary: T): T {
  const output: Record<string, unknown> = { ...(summary as Record<string, unknown>) };
  if (typeof output.url === 'string') output.url = redactUrl(output.url);
  if (typeof output.upstreamUrl === 'string') output.upstreamUrl = redactUrl(output.upstreamUrl);
  if (typeof output.path === 'string') output.path = redactInlineSecrets(output.path);
  return output as T;
}

/** 对单条抓包详情脱敏 */
export function redactCaptureDetail<T extends object>(detail: T): T {
  const output: Record<string, unknown> = redactCaptureSummary(detail) as Record<string, unknown>;
  if (output.reqHeaders && typeof output.reqHeaders === 'object') {
    output.reqHeaders = redactHeaders(output.reqHeaders as Record<string, unknown>);
  }
  if (output.resHeaders && typeof output.resHeaders === 'object') {
    output.resHeaders = redactHeaders(output.resHeaders as Record<string, unknown>);
  }
  const contentType = String((output.resHeaders as Record<string, unknown> | undefined)?.['content-type'] || '');
  if (typeof output.reqBody === 'string') {
    output.reqBody = redactBodyText(output.reqBody, String((output.reqHeaders as Record<string, unknown> | undefined)?.['content-type'] || ''));
  }
  if (typeof output.resBody === 'string') output.resBody = redactBodyText(output.resBody, contentType);
  // 二进制正文是 base64 不透明数据，无法结构化脱敏，直接整体替换。
  if (typeof output.reqBase64 === 'string') output.reqBase64 = REDACTED;
  if (typeof output.resBase64 === 'string') output.resBase64 = REDACTED;
  return output as T;
}

/** 对 HAR 1.2 文档脱敏（返回新对象，不修改入参） */
export function redactHar(har: unknown): unknown {
  if (!har || typeof har !== 'object') return har;
  const cloned = JSON.parse(JSON.stringify(har)) as {
    log?: {
      entries?: Array<{
        request?: {
          url?: string;
          headers?: Array<{ name?: string; value?: string }>;
          queryString?: Array<{ name?: string; value?: string }>;
          cookies?: Array<{ name?: string; value?: string }>;
          postData?: { mimeType?: string; text?: string };
        };
        response?: {
          headers?: Array<{ name?: string; value?: string }>;
          cookies?: Array<{ name?: string; value?: string }>;
          content?: { mimeType?: string; text?: string };
        };
      }>;
    };
  };
  const entries = cloned.log?.entries;
  if (!Array.isArray(entries)) return cloned;
  for (const entry of entries) {
    const req = entry.request;
    const res = entry.response;
    if (req?.url) req.url = redactUrl(req.url);
    for (const list of [req?.headers, req?.queryString, req?.cookies, res?.headers, res?.cookies]) {
      if (!Array.isArray(list)) continue;
      for (const item of list) {
        const name = String(item.name || '');
        const set = list === req?.queryString ? SENSITIVE_QUERY_KEYS
          : list === req?.headers || list === res?.headers ? SENSITIVE_HEADERS
          : undefined;
        // Cookie 值本质都是凭据，不依赖名称白名单，无条件脱敏。
        if (!set || isSensitiveKey(name, set)) item.value = REDACTED;
      }
    }
    if (req?.postData && typeof req.postData.text === 'string') {
      req.postData.text = String(redactBodyText(req.postData.text, req.postData.mimeType || ''));
    }
    if (res?.content && typeof res.content.text === 'string') {
      res.content.text = String(redactBodyText(res.content.text, res.content.mimeType || ''));
    }
  }
  return cloned;
}
