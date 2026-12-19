/**
 * 抓包过滤的纯逻辑（无 DOM / Node 依赖，浏览器与 Node 共用）。
 * 语法：普通词按 URL/方法/状态码/命中规则/错误匹配；支持
 * `host:`、`path:`、`status:`、`mime:`/`type:`、`duration:`/`time:` 字段过滤，
 * 以及 `-` 前缀取反（如 `-status:404`、`-host:ads.example.com`）。
 * @module ui/capture-filter
 */

export type CaptureFilterField = 'keyword' | 'host' | 'path' | 'status' | 'mime' | 'duration';

export interface CaptureFilterTerm {
  field: CaptureFilterField;
  value: string;
  negate: boolean;
}

/** 同时兼容 RequestContext（matchedRules 为对象）与 UI 摘要（matchedRules 为字符串）。 */
export interface CaptureFilterView {
  url: string;
  method: string;
  host: string;
  path: string;
  statusCode: number;
  mimeType?: string;
  reqHeaders?: Record<string, string>;
  resHeaders?: Record<string, string>;
  timing?: { duration?: number };
  matchedRules: Array<string | { raw: string }>;
  error?: string;
}

const FILTER_FIELD_ALIASES: Record<string, CaptureFilterField> = {
  host: 'host',
  path: 'path',
  status: 'status',
  code: 'status',
  mime: 'mime',
  type: 'mime',
  duration: 'duration',
  time: 'duration'
};

export function parseCaptureFilter(query: string): CaptureFilterTerm[] {
  return String(query || '')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((token) => {
      const match = /^(-)?([A-Za-z]+):(.+)$/.exec(token);
      if (!match) return { field: 'keyword' as const, value: token.replace(/^-/, ''), negate: token.startsWith('-') };
      const field = FILTER_FIELD_ALIASES[match[2].toLowerCase()];
      if (!field) return { field: 'keyword' as const, value: token.replace(/^-/, ''), negate: !!match[1] };
      return { field, value: match[3], negate: !!match[1] };
    });
}

function matchesRangeOrNumber(actual: number, expression: string): boolean {
  const value = expression.trim();
  const comparator = /^(>=|<=|>|<|=)?\s*(\d+)$/.exec(value);
  if (comparator) {
    const expected = Number(comparator[2]);
    switch (comparator[1]) {
      case '>': return actual > expected;
      case '>=': return actual >= expected;
      case '<': return actual < expected;
      case '<=': return actual <= expected;
      case '=': return actual === expected;
      default: return actual === expected;
    }
  }
  const between = /^(\d+)\s*-\s*(\d+)$/.exec(value);
  if (between) return actual >= Number(between[1]) && actual <= Number(between[2]);
  const hundreds = /^(\d)xx$/i.exec(value);
  if (hundreds) {
    const base = Number(hundreds[1]) * 100;
    return actual >= base && actual < base + 100;
  }
  return false;
}

function normalizedMime(item: CaptureFilterView): string {
  const raw = item.mimeType || item.resHeaders?.['content-type'] || item.reqHeaders?.['content-type'] || '';
  return raw.toLowerCase().split(';')[0].trim();
}

function matchesTerm(item: CaptureFilterView, term: CaptureFilterTerm): boolean {
  const value = term.value.toLowerCase();
  switch (term.field) {
    case 'host':
      return item.host.toLowerCase().includes(value);
    case 'path':
      return item.path.toLowerCase().includes(value);
    case 'status':
      return matchesRangeOrNumber(item.statusCode, term.value);
    case 'mime': {
      const mime = normalizedMime(item);
      const short = mime.replace(/^(application|text)\//, '');
      return mime.includes(value) || short.includes(value);
    }
    case 'duration': {
      const duration = item.timing?.duration ?? 0;
      // 纯数字表示「至少 N ms」；写成 >N / <N 时按比较符处理。
      if (/^\d+$/.test(term.value.trim())) return duration >= Number(term.value.trim());
      return matchesRangeOrNumber(duration, term.value);
    }
    case 'keyword':
      return matchesKeyword(item, value);
  }
}

/** 按解析后的条件匹配单条抓包；所有条件为 AND，取反条件取反后参与 AND。 */
export function matchesCaptureFilter(item: CaptureFilterView, terms: CaptureFilterTerm[]): boolean {
  return terms.every((term) => (term.negate ? !matchesTerm(item, term) : matchesTerm(item, term)));
}

export function filterCaptureItems<T extends CaptureFilterView>(
  items: readonly T[],
  query: string,
  limit = 200
): T[] {
  const terms = parseCaptureFilter(query);
  const result: T[] = [];
  for (let index = items.length - 1; index >= 0 && result.length < limit; index--) {
    if (matchesCaptureFilter(items[index], terms)) result.push(items[index]);
  }
  return result;
}

function matchesKeyword(item: CaptureFilterView, keyword: string): boolean {
  if (item.url.toLowerCase().includes(keyword)) return true;
  if (item.method.toLowerCase() === keyword) return true;
  if (String(item.statusCode) === keyword) return true;
  if (item.matchedRules.some((rule) => (typeof rule === 'string' ? rule : rule.raw).toLowerCase().includes(keyword))) return true;
  if (item.error?.toLowerCase().includes(keyword)) return true;
  return false;
}
