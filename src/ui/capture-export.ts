/**
 * 抓包导出 / 暂停状态的纯函数（无 DOM 依赖，浏览器与 Node 测试共用）。
 * 导出只使用 UI 已加载的抓包摘要，不额外访问管理 API。
 * @module ui/capture-export
 */

export interface ExportCapture {
  id: string;
  startedAt: number;
  method: string;
  url: string;
  host?: string;
  path?: string;
  statusCode: number;
  error?: string;
  mimeType?: string;
  reqBodySize?: number;
  resBodySize?: number;
  timing?: { duration?: number };
  matchedRules?: string[];
  reqHeaders?: Record<string, string>;
  reqBody?: string;
}

/** 与 HAR 并列的对象数组导出，保留 UI 当前列看到的内容。 */
export function buildJsonExport(items: readonly ExportCapture[]): string {
  return JSON.stringify(items, null, 2);
}

function isoTime(value: number): string {
  return Number.isFinite(value) ? new Date(value).toISOString() : '';
}

function csvCell(value: unknown): string {
  const text = value === undefined || value === null ? '' : String(value);
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/** 生成 UTF-8 CSV（带 BOM 便于 Excel 正确识别中文）。 */
export function buildCsvExport(items: readonly ExportCapture[]): string {
  const header = ['id', 'startedAt', 'method', 'url', 'host', 'path', 'statusCode', 'mimeType', 'reqBodySize', 'resBodySize', 'duration(ms)', 'matchedRules', 'error'];
  const rows = items.map((item) => [
    item.id,
    isoTime(item.startedAt),
    item.method,
    item.url,
    item.host || '',
    item.path || '',
    item.statusCode || '',
    mimeOf(item),
    item.reqBodySize ?? 0,
    item.resBodySize ?? 0,
    item.timing?.duration ?? 0,
    (item.matchedRules || []).join(' | '),
    item.error || ''
  ]);
  return `\uFEFF${[header, ...rows].map((row) => row.map(csvCell).join(',')).join('\r\n')}\r\n`;
}

function mimeOf(item: ExportCapture): string {
  return (item.mimeType || '').split(';')[0].trim();
}

/** POSIX shell 单引号转义，避免 URL / header 中的引号被解释。 */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** 每条抓包生成一条可重放的 cURL 命令；有详情时带上请求头与请求体。 */
export function buildCurlExport(
  items: readonly Pick<ExportCapture, 'method' | 'url' | 'reqHeaders' | 'reqBody'>[]
): string {
  const lines = items.map((item) => {
    const parts = [`curl -X ${item.method} ${shellQuote(item.url)}`];
    for (const [name, value] of Object.entries(item.reqHeaders || {})) {
      parts.push(`-H ${shellQuote(`${name}: ${value}`)}`);
    }
    if (item.reqBody) parts.push(`--data-binary ${shellQuote(item.reqBody)}`);
    return parts.join(' \\\n  ');
  });
  return lines.length ? `${lines.join('\n')}\n` : '';
}

export const PAUSE_STORAGE_KEY = 'jproxy.capturePaused';

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function safeStorage(storage?: StorageLike | null): StorageLike | undefined {
  if (storage) return storage;
  try {
    return typeof localStorage === 'undefined' ? undefined : (localStorage as StorageLike);
  } catch {
    return undefined;
  }
}

/** 读取暂停偏好；localStorage 不可用或值非法时返回 false。 */
export function readPausePreference(storage?: StorageLike | null): boolean {
  try {
    return safeStorage(storage)?.getItem(PAUSE_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

/** 写入暂停偏好；隐私模式下静默失败，不影响抓包功能。 */
export function writePausePreference(paused: boolean, storage?: StorageLike | null): void {
  try {
    safeStorage(storage)?.setItem(PAUSE_STORAGE_KEY, paused ? '1' : '0');
  } catch {
    /* 忽略持久化失败 */
  }
}

/** 把关键字与各字段输入（含 - 前缀取反）拼成管理 API 的 q 参数。 */
export function composeCaptureQuery(keyword: string, tokens: readonly string[]): string {
  return [keyword.trim(), ...tokens.map((token) => token.trim()).filter(Boolean)].filter(Boolean).join(' ');
}
