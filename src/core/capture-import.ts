/**
 * 外部抓包导入：把 HAR 1.2（Chrome DevTools / Charles / Fiddler 等）或 jProxy JSON 导出
 * 归一化为 RequestContext，供控制台「导入」TAB 展示与导出复用。
 * 纯逻辑，无 DOM 依赖；可在 Node / VS Code 扩展宿主中直接调用。
 * @module core/capture-import
 */

import type { ProxyRule, RequestContext } from '../types';

export type CaptureImportFormat = 'har' | 'json';

export interface CaptureImportOptions {
  /** 导入来源标识（通常为文件名） */
  source?: string;
  /** 导入时间戳（用于 importedAt 与缺失 startedAt 的兜底） */
  now?: number;
}

export interface CaptureImportResult {
  format: CaptureImportFormat;
  captures: RequestContext[];
  /** 输入文件中的记录总数 */
  total: number;
  /** 因缺少 URL/无法解析而跳过的记录数 */
  skipped: number;
  warnings: string[];
}

type UnknownRecord = Record<string, unknown>;

let importSequence = 0;

function isRecord(value: unknown): value is UnknownRecord {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function textOf(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function numberOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function nextImportId(startedAt: number): string {
  importSequence = (importSequence + 1) % 0xffff;
  const stamp = Math.max(0, Math.floor(startedAt)).toString(36);
  const random = Math.random().toString(36).slice(2, 7);
  return `imp-${stamp}-${importSequence.toString(36)}-${random}`;
}

/** 解析 headers：兼容 HAR 数组与普通对象，统一小写并合并重名头。 */
export function normalizeImportHeaders(raw: unknown): Record<string, string> {
  const result: Record<string, string> = {};
  const append = (name: string, value: string): void => {
    if (!name) return;
    const key = name.toLowerCase();
    // HTTP/2 伪头（:method / :path 等）不写入普通头表
    if (key.startsWith(':')) return;
    if (!(key in result)) result[key] = value;
    else if (result[key] !== value) result[key] = `${result[key]}, ${value}`;
  };
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (isRecord(item)) append(textOf(item.name), textOf(item.value));
    }
  } else if (isRecord(raw)) {
    for (const [name, value] of Object.entries(raw)) {
      if (Array.isArray(value)) {
        for (const entry of value) append(name, String(entry));
      } else if (value !== undefined && value !== null) {
        append(name, typeof value === 'string' ? value : String(value));
      }
    }
  }
  return result;
}

function decodeBase64OrText(text: string, encoding: string): Buffer | null {
  if (!text) return null;
  if (encoding.toLowerCase() === 'base64') {
    try {
      return Buffer.from(text, 'base64');
    } catch {
      return Buffer.from(text, 'utf8');
    }
  }
  return Buffer.from(text, 'utf8');
}

/** HAR 请求/响应正文已是解码后的内容，去掉压缩头避免详情页再次解压失败。 */
function stripCompressionHeaders(headers: Record<string, string>, body: Buffer | null): Record<string, string> {
  if (!body || !body.length) return headers;
  if (!('content-encoding' in headers) && !('content-length' in headers)) return headers;
  const next = { ...headers };
  delete next['content-encoding'];
  if ('content-length' in next) next['content-length'] = String(body.length);
  return next;
}

function requestPostBody(postData: unknown): Buffer | null {
  if (!isRecord(postData)) return null;
  if (typeof postData.text === 'string' && postData.text) {
    return decodeBase64OrText(postData.text, textOf(postData.encoding));
  }
  if (Array.isArray(postData.params)) {
    const pairs = postData.params
      .filter(isRecord)
      .map((param) => `${encodeURIComponent(textOf(param.name))}=${encodeURIComponent(textOf(param.value))}`);
    if (pairs.length) return Buffer.from(pairs.join('&'), 'utf8');
  }
  return null;
}

function responseContentBody(content: unknown): Buffer | null {
  if (!isRecord(content)) return null;
  if (typeof content.text === 'string' && content.text) {
    return decodeBase64OrText(content.text, textOf(content.encoding));
  }
  return null;
}

function headersArrayOrObject(raw: unknown): Record<string, string> {
  return normalizeImportHeaders(raw);
}

function parseUrlParts(url: string): { host: string; path: string; isHttps: boolean; targetPort?: number } {
  try {
    const parsed = new URL(url);
    const isHttps = parsed.protocol === 'https:' || parsed.protocol === 'wss:';
    const targetPort = Number(parsed.port) || (isHttps ? 443 : 80);
    return { host: parsed.host, path: `${parsed.pathname}${parsed.search}`, isHttps, targetPort };
  } catch {
    return { host: '', path: '/', isHttps: url.startsWith('https://') || url.startsWith('wss://') };
  }
}

function normalizeTiming(raw: unknown, time: unknown): RequestContext['timing'] {
  const timing: RequestContext['timing'] = {};
  const source = isRecord(raw) ? raw : {};
  const clean = (value: unknown): number | undefined =>
    typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
  const dns = clean(source.dns);
  const connect = clean(source.connect);
  const wait = clean(source.wait);
  const receive = clean(source.receive);
  const total = clean(time);
  if (dns !== undefined) timing.dns = dns;
  if (connect !== undefined) timing.connect = connect;
  if (wait !== undefined) timing.firstByte = wait;
  const sum = (dns ?? 0) + (connect ?? 0) + (wait ?? 0) + (receive ?? 0);
  const duration = total ?? (sum > 0 ? sum : 0);
  if (duration > 0 || total === 0) timing.duration = duration;
  return timing;
}

function ruleFromUnknown(raw: unknown, index: number): ProxyRule | undefined {
  if (typeof raw === 'string' && raw.trim()) {
    return {
      id: `import-rule-${index}`,
      line: 0,
      raw: raw.trim(),
      pattern: raw.trim(),
      patternType: 'all',
      operators: [],
      enabled: true
    };
  }
  if (isRecord(raw)) {
    const ruleText = textOf(raw.raw) || textOf(raw.pattern);
    if (!ruleText) return undefined;
    return {
      id: textOf(raw.id) || `import-rule-${index}`,
      line: numberOr(raw.line, 0),
      raw: textOf(raw.raw) || ruleText,
      pattern: textOf(raw.pattern) || ruleText,
      patternType: 'all',
      operators: Array.isArray(raw.operators)
        ? raw.operators.map((op) => {
            if (isRecord(op)) {
              const name = textOf(op.name);
              const value = op.value === undefined ? '' : String(op.value);
              return { name, value, raw: textOf(op.raw) || `${name}://${value}` };
            }
            return { name: String(op), value: '', raw: String(op) };
          })
        : [],
      enabled: raw.enabled === undefined ? true : !!raw.enabled,
      ...(typeof raw.group === 'string' ? { group: raw.group } : {})
    };
  }
  return undefined;
}

function parseMatchedRules(raw: unknown): ProxyRule[] {
  if (!Array.isArray(raw)) return [];
  const rules: ProxyRule[] = [];
  raw.forEach((item, index) => {
    const rule = ruleFromUnknown(item, index);
    if (rule) rules.push(rule);
  });
  return rules;
}

function errorFromEntry(entry: UnknownRecord): string | undefined {
  const direct = entry._error ?? entry.error;
  if (typeof direct === 'string' && direct.trim()) return direct.trim();
  if (isRecord(direct)) {
    const message = textOf(direct.message) || textOf(direct.text);
    if (message) return message;
  }
  const comment = textOf(entry.comment) || textOf(entry._comment);
  const match = /jproxy error:\s*([^;]+)/i.exec(comment);
  return match ? match[1].trim() : undefined;
}

function harEntryToContext(
  entry: UnknownRecord,
  index: number,
  format: CaptureImportFormat,
  source: string,
  now: number
): RequestContext | undefined {
  const request = isRecord(entry.request) ? entry.request : {};
  const response = isRecord(entry.response) ? entry.response : {};
  const rawUrl = textOf(request.url);
  if (!rawUrl) return undefined;
  const method = (textOf(request.method) || 'GET').toUpperCase();
  const parts = parseUrlParts(rawUrl);
  const startedParsed = Date.parse(textOf(entry.startedDateTime));
  const startedAt = Number.isFinite(startedParsed) ? startedParsed : now + index;
  const timing = normalizeTiming(entry.timings, entry.time);
  const reqBody = requestPostBody(request.postData);
  const resBody = responseContentBody(response.content);
  const reqHeaders = stripCompressionHeaders(headersArrayOrObject(request.headers), reqBody);
  const resHeaders = stripCompressionHeaders(headersArrayOrObject(response.headers), resBody);
  const resContent = isRecord(response.content) ? response.content : {};
  const resMime = textOf(resContent.mimeType);
  if (resMime && !resHeaders['content-type']) resHeaders['content-type'] = resMime;
  const reqMime = isRecord(request.postData) ? textOf(request.postData.mimeType) : '';
  if (reqMime && !reqHeaders['content-type']) reqHeaders['content-type'] = reqMime;
  const statusCode = numberOr(response.status, 0);
  const isWebSocket =
    Array.isArray(entry._webSocketMessages) ||
    (statusCode === 101 && (resHeaders.upgrade || '').toLowerCase() === 'websocket');
  const error = errorFromEntry(entry);
  const comment = textOf(entry.comment);
  const serverIp = textOf(entry.serverIPAddress) || textOf(entry._serverIPAddress);
  const clientIp = textOf(entry.clientIPAddress) || textOf(entry._clientIPAddress);
  const duration = timing.duration ?? 0;
  return {
    id: nextImportId(startedAt),
    startedAt,
    endedAt: startedAt + duration,
    method,
    url: rawUrl,
    path: parts.path,
    host: parts.host,
    isHttps: parts.isHttps,
    httpVersion: textOf(response.httpVersion) || textOf(request.httpVersion) || '1.1',
    reqHeaders,
    resHeaders,
    reqBody,
    resBody,
    statusCode,
    ...(textOf(response.statusText) ? { statusMessage: textOf(response.statusText) } : {}),
    ...(clientIp ? { remoteIp: clientIp } : {}),
    ...(serverIp && /^\d{1,3}(?:\.\d{1,3}){3}$|:/.test(serverIp) ? { targetIp: serverIp.replace(/^\[|\]$/g, '') } : {}),
    ...(parts.targetPort ? { targetPort: parts.targetPort } : {}),
    matchedRules: [],
    timing,
    meta: {
      imported: true,
      importSource: source,
      importFormat: format,
      ...(comment ? { comment } : {})
    },
    ...(isWebSocket ? { isWebSocket: true } : {}),
    ...(error ? { error } : {}),
    imported: true,
    importSource: source,
    importFormat: format,
    importedAt: now
  };
}

function jsonItemToContext(
  item: UnknownRecord,
  index: number,
  source: string,
  now: number
): RequestContext | undefined {
  const rawUrl = textOf(item.url);
  if (!rawUrl) return undefined;
  const parts = parseUrlParts(rawUrl);
  const startedAt = numberOr(item.startedAt, now + index);
  const reqHeaders = normalizeImportHeaders(item.reqHeaders ?? item.requestHeaders);
  const resHeaders = normalizeImportHeaders(item.resHeaders ?? item.responseHeaders);
  const reqBase64 = textOf(item.reqBase64 ?? item.requestBase64);
  const resBase64 = textOf(item.resBase64 ?? item.responseBase64);
  const reqBody = reqBase64
    ? decodeBase64OrText(reqBase64, 'base64')
    : typeof item.reqBody === 'string'
      ? Buffer.from(item.reqBody, 'utf8')
      : null;
  const resBody = resBase64
    ? decodeBase64OrText(resBase64, 'base64')
    : typeof item.resBody === 'string'
      ? Buffer.from(item.resBody, 'utf8')
      : null;
  const mime = textOf(item.mimeType);
  if (mime && !resHeaders['content-type'] && !reqHeaders['content-type']) resHeaders['content-type'] = mime;
  const timingRaw = isRecord(item.timing) ? item.timing : {};
  const duration = numberOr(timingRaw.duration, 0);
  const timing = normalizeTiming(timingRaw, duration);
  const statusCode = numberOr(item.statusCode, 0);
  const error = textOf(item.error);
  const host = textOf(item.host) || parts.host;
  const path = textOf(item.path) || parts.path;
  return {
    id: nextImportId(startedAt),
    startedAt,
    endedAt: startedAt + duration,
    method: (textOf(item.method) || 'GET').toUpperCase(),
    url: rawUrl,
    path,
    host,
    isHttps: typeof item.isHttps === 'boolean' ? item.isHttps : parts.isHttps,
    httpVersion: textOf(item.httpVersion) || '1.1',
    reqHeaders,
    resHeaders,
    reqBody,
    resBody,
    statusCode,
    ...(textOf(item.statusMessage) ? { statusMessage: textOf(item.statusMessage) } : {}),
    ...(textOf(item.remoteIp) ? { remoteIp: textOf(item.remoteIp) } : {}),
    ...(typeof item.clientPort === 'number' ? { clientPort: item.clientPort } : {}),
    ...(textOf(item.targetIp) ? { targetIp: textOf(item.targetIp) } : {}),
    ...(typeof item.targetPort === 'number' ? { targetPort: item.targetPort } : { ...(parts.targetPort ? { targetPort: parts.targetPort } : {}) }),
    ...(textOf(item.upstreamUrl) ? { upstreamUrl: textOf(item.upstreamUrl) } : {}),
    ...(textOf(item.upstreamProxy) ? { upstreamProxy: textOf(item.upstreamProxy) } : {}),
    matchedRules: parseMatchedRules(item.matchedRules),
    timing,
    meta: { imported: true, importSource: source, importFormat: 'json' as const },
    ...(item.isWebSocket === true ? { isWebSocket: true } : {}),
    ...(error ? { error } : {}),
    imported: true,
    importSource: source,
    importFormat: 'json',
    importedAt: now
  };
}

/** 判断格式（仅解析 JSON 顶层结构，不抛出）。 */
export function detectCaptureImportFormat(content: string): CaptureImportFormat | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return undefined;
  }
  if (Array.isArray(parsed)) {
    return parsed.some((item) => isRecord(item) && isRecord(item.request) && isRecord(item.response))
      ? 'har'
      : 'json';
  }
  if (isRecord(parsed)) {
    if (isRecord(parsed.log) && Array.isArray(parsed.log.entries)) return 'har';
    if (Array.isArray(parsed.entries)) return 'har';
    if (Array.isArray(parsed.items)) return 'json';
    if (typeof parsed.url === 'string') return 'json';
  }
  return undefined;
}

function extractEntries(parsed: unknown): { format: CaptureImportFormat; entries: unknown[] } | undefined {
  if (Array.isArray(parsed)) {
    const format: CaptureImportFormat = parsed.some(
      (item) => isRecord(item) && isRecord(item.request) && isRecord(item.response)
    )
      ? 'har'
      : 'json';
    return { format, entries: parsed };
  }
  if (!isRecord(parsed)) return undefined;
  if (isRecord(parsed.log) && Array.isArray(parsed.log.entries)) {
    return { format: 'har', entries: parsed.log.entries };
  }
  if (Array.isArray(parsed.entries)) return { format: 'har', entries: parsed.entries };
  if (Array.isArray(parsed.items)) return { format: 'json', entries: parsed.items };
  if (typeof parsed.url === 'string') return { format: 'json', entries: [parsed] };
  return undefined;
}

/** 解析 HAR 1.2 文本或已解析对象。 */
export function parseHar(input: string | unknown, options: CaptureImportOptions = {}): RequestContext[] {
  const parsed = typeof input === 'string' ? JSON.parse(input) : input;
  const log = isRecord(parsed) && isRecord(parsed.log) ? parsed.log : parsed;
  const entries = isRecord(log) && Array.isArray(log.entries)
    ? log.entries
    : Array.isArray(parsed)
      ? parsed
      : undefined;
  if (!entries) throw new Error('不是合法的 HAR 文件：缺少 log.entries');
  return parseHarEntries(entries, options);
}

function parseHarEntries(entries: unknown[], options: CaptureImportOptions): RequestContext[] {
  const now = options.now ?? Date.now();
  const source = options.source || 'imported';
  const captures: RequestContext[] = [];
  entries.forEach((entry, index) => {
    if (!isRecord(entry)) return;
    const ctx = harEntryToContext(entry, index, 'har', source, now);
    if (ctx) captures.push(ctx);
  });
  return captures;
}

/** 解析 jProxy JSON 导出（对象数组、{items:[...]} 或单条抓包对象）。 */
export function parseJproxyJson(input: string | unknown, options: CaptureImportOptions = {}): RequestContext[] {
  const parsed = typeof input === 'string' ? JSON.parse(input) : input;
  const extracted = extractEntries(parsed);
  if (!extracted) throw new Error('不是合法的 jProxy JSON 文件');
  const now = options.now ?? Date.now();
  const source = options.source || 'imported';
  const captures: RequestContext[] = [];
  extracted.entries.forEach((entry, index) => {
    if (!isRecord(entry)) return;
    const ctx = isRecord(entry.request) && isRecord(entry.response)
      ? harEntryToContext(entry, index, 'json', source, now)
      : jsonItemToContext(entry, index, source, now);
    if (ctx) captures.push(ctx);
  });
  return captures;
}

/** 自动识别格式并解析为抓包上下文；无有效记录时抛出可读错误。 */
export function parseCaptureImport(content: string, options: CaptureImportOptions = {}): CaptureImportResult {
  const raw = String(content ?? '').replace(/^\uFEFF/, '');
  if (!raw.trim()) throw new Error('导入内容为空');
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('不支持的抓包文件格式：仅支持 HAR 1.2 或 jProxy JSON 导出');
  }
  const extracted = extractEntries(parsed);
  if (!extracted) {
    throw new Error('不支持的抓包文件格式：仅支持 HAR 1.2（log.entries）或 jProxy JSON 导出');
  }
  const now = options.now ?? Date.now();
  const source = options.source || 'imported';
  const captures: RequestContext[] = [];
  let skipped = 0;
  const warnings: string[] = [];
  extracted.entries.forEach((entry, index) => {
    if (!isRecord(entry)) {
      skipped += 1;
      return;
    }
    const ctx = extracted.format === 'har'
      ? harEntryToContext(entry, index, 'har', source, now)
      : isRecord(entry.request) && isRecord(entry.response)
        ? harEntryToContext(entry, index, 'json', source, now)
        : jsonItemToContext(entry, index, source, now);
    if (ctx) captures.push(ctx);
    else skipped += 1;
  });
  if (!captures.length) {
    if (warnings.length) throw new Error(warnings[0]);
    throw new Error('未在上传文件中找到可导入的抓包记录');
  }
  return {
    format: extracted.format,
    captures,
    total: extracted.entries.length,
    skipped,
    warnings
  };
}
