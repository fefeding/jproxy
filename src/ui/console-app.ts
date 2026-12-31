/**
 * 控制台应用（浏览器端）：概览 / 规则编辑 / 抓包 / 插件四个视图。
 * 与框架无关，通过 fetch 调用管理 API。VSCode webview 通过适配层复用同一套 UI。
 * @module ui/console-app
 */

import { createRuleEditor } from './rule-editor';
import { createSimpleRuleEditor } from './simple-rules';
import { getLocale, t, toggleLocale, subscribeLocale, watchSystemLocale, hasExplicitLocale, LOCALE_LABELS } from './i18n';
import { getMode, getResolvedMode, toggleMode, subscribeTheme, watchThemeChanges, watchSystemTheme } from './theme';
import { filterCaptureItems } from './capture-filter';
import { detectLanguage, escapeHtml, highlightCode } from './highlight';
import type { CodeLanguage } from './highlight';
import { formatCode } from './format';
import {
  buildCsvExport,
  buildCurlExport,
  buildJsonExport,
  composeCaptureQuery,
  readPausePreference,
  writePausePreference
} from './capture-export';
import type { RuleIssue, RuleValidation } from '../rules/validate';
import { defaultRulesComment } from '../rules/reference';

export interface OperatorRef {
  name: string;
  description: string;
  descriptionEn?: string;
  syntax: string;
  syntaxEn?: string;
  example: string;
  phase: string;
}

/**
 * 分栏断点必须与 styles.ts 的 `@media (max-width:1100px)` 一致：
 * 该媒体查询隐藏 `.rules-side` / `.splitter` 并把布局强制为单列。
 * 若 JS 仍按容器宽度写内联 `grid-template-columns`，被隐藏的两列会继续占位，
 * 在 webview 里表现为内容只占左侧一部分、右侧一大片空白。
 */
export const SPLITTER_COLLAPSE_VIEWPORT = 1100;
export const SPLITTER_MIN_LAYOUT_WIDTH = 700;

/** 窄视口或窄容器下分栏应折叠为单列，不写内联列宽。 */
export function shouldCollapseSplitter(viewportWidth: number, layoutWidth: number): boolean {
  return viewportWidth <= SPLITTER_COLLAPSE_VIEWPORT || layoutWidth < SPLITTER_MIN_LAYOUT_WIDTH;
}

/** 按当前界面语言取操作符说明 / 语法 / 校验消息 */
function localized(value: string, english: string | undefined): string {
  return getLocale() === 'en-US' ? english || value : value;
}
function opDescription(ref: OperatorRef): string {
  return localized(ref.description, ref.descriptionEn);
}
function opSyntax(ref: OperatorRef): string {
  return localized(ref.syntax, ref.syntaxEn);
}
function localizeIssues(list: RuleIssue[]): RuleIssue[] {
  return list.map((issue) => ({ ...issue, message: localized(issue.message, issue.messageEn) }));
}

/** 抓包页规则下拉框所需的规则摘要（由管理 API 提供） */
export interface RuleOption {
  id: string;
  line: number;
  raw: string;
  pattern: string;
  group?: string;
  enabled: boolean;
  operators: string[];
}

export type CaptureSource = 'live' | 'imported';

export interface CaptureRuleFacet {
  rule: string;
  count: number;
}

export interface CaptureImportTab {
  name: string;
  count: number;
}

export interface CaptureListResult {
  total: number;
  items: CaptureSummary[];
  /** 当前查询下实时抓包的规则分布（供规则 TAB 使用） */
  ruleFacets?: CaptureRuleFacet[];
  /** 当前查询下未命中任何规则的实时抓包数 */
  unmatched?: number;
  liveMatching?: number;
  importedTotal?: number;
  importedMatching?: number;
  source?: CaptureSource;
  package?: string;
  /** 已导入的包列表（每个包一个 TAB，名称为包名/文件名） */
  importTabs?: CaptureImportTab[];
}

export interface CaptureImportResult {
  ok?: boolean;
  imported: number;
  skipped?: number;
  format?: string;
  total?: number;
  stored?: number;
  source?: string;
  package?: string;
  importTabs?: CaptureImportTab[];
  message?: string;
}

export interface CaptureSummary {
  id: string;
  startedAt: number;
  method: string;
  url: string;
  host: string;
  path: string;
  isHttps: boolean;
  isWebSocket?: boolean;
  statusCode: number;
  error?: string;
  timing: { duration?: number; dns?: number; connect?: number; firstByte?: number };
  httpVersion?: string;
  remoteIp?: string;
  clientPort?: number;
  targetIp?: string;
  targetPort?: number;
  upstreamUrl?: string;
  upstreamProxy?: string;
  matchedRules: string[];
  reqBodySize: number;
  resBodySize: number;
  mimeType: string;
  imported?: boolean;
  importSource?: string;
  importFormat?: 'har' | 'json';
  importedAt?: number;
}

export interface CaptureDetail {
  id: string;
  method: string;
  url: string;
  httpVersion: string;
  statusCode: number;
  statusMessage?: string;
  remoteIp?: string;
  clientPort?: number;
  targetIp?: string;
  targetPort?: number;
  upstreamUrl?: string;
  upstreamProxy?: string;
  timing: { dns?: number; connect?: number; firstByte?: number; duration?: number };
  error?: string;
  reqHeaders: Record<string, string>;
  resHeaders: Record<string, string>;
  reqBody: string;
  resBody: string;
  reqBase64?: string;
  resBase64?: string;
  reqBinary?: boolean;
  resBinary?: boolean;
  reqTruncated?: boolean;
  resTruncated?: boolean;
  reqEncoding?: string;
  resEncoding?: string;
  reqBodySize: number;
  resBodySize: number;
  matchedRules: Array<{ id: string; line: number; raw: string; pattern: string; operators: string[]; valueRefs: string[] }>;
  imported?: boolean;
  importSource?: string;
  importFormat?: 'har' | 'json';
  importedAt?: number;
}

export interface PluginInfo {
  name: string;
  version?: string;
  description?: string;
  source?: string;
  operators: string[];
  scripts: string[];
  ui?: { label?: string; title?: string; viewType?: string };
}

export interface PluginStatus {
  dir: string;
  configured: string[];
  auto: boolean;
  errors: Array<{ source: string; name?: string; message: string }>;
}

/** 管理端 SSE 推送的轻量事件（不携带完整抓包/规则内容，收到后再按需拉取）。 */
export interface ConsoleEvent {
  type: 'captures' | 'status' | 'rules';
  total?: number;
  paused?: boolean;
  /** /api/status 风格的字段名，兼容部分宿主推送 */
  capturesPaused?: boolean;
  change?: string;
  rules?: number;
  disconnected?: boolean;
}

export interface CaInfo {
  cert: string;
  path: string;
  platform: string;
  command: string;
  trusted?: boolean;
}

export interface CaInstallResult {
  ok: boolean;
  message: string;
  command?: string;
  certPath?: string;
  manual?: boolean;
  trusted?: boolean;
}

/** 传输层：控制台用 fetch，VSCode webview 用消息桥实现同一接口 */
export interface ConsoleTransport {
  getStatus(): Promise<Record<string, unknown>>;
  getRules(): Promise<{ raw: string; values: Record<string, string>; rules: RuleOption[]; validation: RuleValidation }>;
  saveRules(raw: string, values: Record<string, string>): Promise<{ ok: boolean; message?: string; validation?: RuleValidation }>;
  validateRules(raw: string, values?: Record<string, string>): Promise<RuleValidation>;
  testPattern(pattern: string, url: string): Promise<{ matched: boolean }>;
  getOperators(): Promise<{ builtin: OperatorRef[]; custom: string[] }>;
  getPlugins(): Promise<PluginInfo[]>;
  getPluginStatus?(): Promise<PluginStatus>;
  reloadPlugins?(): Promise<void>;
  getCaptures(query: string, rule?: string, source?: CaptureSource, unmatched?: boolean, pkg?: string): Promise<CaptureListResult>;
  getCapture(id: string): Promise<CaptureDetail>;
  deleteCapture(id: string): Promise<void>;
  clearCaptures(source?: CaptureSource, pkg?: string): Promise<void>;
  /** 导入外部抓包（HAR 1.2 / jProxy JSON 文本），返回导入条数 */
  importCaptures?(content: string, filename?: string): Promise<CaptureImportResult>;
  exportHar(query: string, rule?: string, ids?: string[], options?: { source?: CaptureSource; unmatched?: boolean; package?: string }): Promise<Blob>;
  setSystemProxy?(address: string | null): Promise<void>;
  getCaInfo?(): Promise<CaInfo>;
  installCa?(): Promise<CaInstallResult | void>;
  setMitm?(enabled: boolean): Promise<void>;
  /** 服务端抓包开关；不提供时暂停仅作用于当前界面刷新。 */
  setCapturePaused?(paused: boolean): Promise<void>;
  /** SSE 订阅；不支持的宿主（如 VSCode webview）继续用轮询。 */
  subscribeEvents?(listener: (event: ConsoleEvent) => void): () => void;
}

function captureCell(key: CaptureColumnKey, item: CaptureSummary): HTMLTableCellElement {
  if (key === 'method') {
    const td = el('td');
    td.appendChild(el('span', `method ${item.method.toLowerCase()}`, item.method));
    return td;
  }
  if (key === 'status') {
    const td = el('td');
    td.appendChild(el('span', `status ${statusClass(item.statusCode)}`, item.error ? 'ERR' : String(item.statusCode || '—')));
    return td;
  }
  const muted = key === 'size' || key === 'reqSize' || key === 'time' || key === 'dns' || key === 'connect' || key === 'firstByte';
  const td = el('td', key === 'url' ? 'url-cell' : muted ? 'size-cell' : undefined, columnText(key, item));
  if (key === 'url') {
    const slash = item.url.indexOf('/', item.url.indexOf('://') + 3);
    td.innerHTML = `<span class="host">${escapeHtml(item.url.slice(0, slash))}</span>${escapeHtml(item.url.slice(slash))}`;
  }
  if (key === 'rules') td.title = item.matchedRules.join('\n');
  if (key === 'target') td.title = item.url;
  return td;
}

type SplitSide = 'left' | 'right';

/** 隐私模式 / 受限 webview 下访问 localStorage 本身就会抛错，读写统一降级为默认值 */
function storageGet(key: string): string | null {
  try {
    return globalThis.localStorage?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

function storageSet(key: string, value: string): void {
  try {
    globalThis.localStorage?.setItem(key, value);
  } catch {
    /* 忽略持久化失败 */
  }
}

/** 为左右分栏加入可拖动的 6px 分隔线，宽度比例存 localStorage */
function createSplitter(
  layout: HTMLElement,
  rightPane: HTMLElement,
  storageKey: string,
  defaultRatio: number,
  side: SplitSide
): { apply(): void; destroy(): void } {
  const divider = el('div', 'splitter');
  divider.title = t('common.resize');
  divider.setAttribute('data-i18n-title', 'common.resize');
  layout.insertBefore(divider, rightPane);

  let ratio = defaultRatio;
  const saved = Number(storageGet(storageKey));
  if (Number.isFinite(saved) && saved > 0.1 && saved < 0.9) ratio = saved;

  function apply(): void {
    const rect = layout.getBoundingClientRect();
    const viewportWidth = typeof window === 'undefined' ? 0 : window.innerWidth;
    if (shouldCollapseSplitter(viewportWidth, rect.width)) {
      layout.style.gridTemplateColumns = '';
      return;
    }
    const total = rect.width - 6;
    const min = Math.min(280, total / 2);
    const size = Math.max(min, Math.min(total - min, ratio * total));
    layout.style.gridTemplateColumns =
      side === 'left' ? `${Math.round(size)}px 6px 1fr` : `1fr 6px ${Math.round(size)}px`;
  }

  function persist(): void {
    storageSet(storageKey, String(ratio));
  }

  let dragging = false;
  let previousCursor = '';
  let previousSelect = '';
  const onMove = (event: PointerEvent): void => {
    if (!dragging) return;
    const rect = layout.getBoundingClientRect();
    const total = rect.width - 6;
    const min = Math.min(280, total / 2);
    const raw = side === 'left' ? event.clientX - rect.left : rect.right - event.clientX;
    ratio = Math.max(min, Math.min(total - min, raw)) / total;
    apply();
  };
  const onUp = (): void => {
    if (!dragging) return;
    dragging = false;
    divider.classList.remove('dragging');
    document.body.style.cursor = previousCursor;
    document.body.style.userSelect = previousSelect;
    persist();
  };

  divider.addEventListener('pointerdown', (event) => {
    if (layout.getBoundingClientRect().width < 700) return;
    dragging = true;
    previousCursor = document.body.style.cursor;
    previousSelect = document.body.style.userSelect;
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
    divider.classList.add('dragging');
    divider.setPointerCapture(event.pointerId);
    event.preventDefault();
  });
  divider.addEventListener('pointermove', onMove);
  divider.addEventListener('pointerup', onUp);
  divider.addEventListener('pointercancel', onUp);
  divider.addEventListener('lostpointercapture', onUp);
  divider.addEventListener('dblclick', () => {
    ratio = defaultRatio;
    apply();
    persist();
  });
  window.addEventListener('resize', apply);
  apply();

  return {
    apply,
    destroy() {
      window.removeEventListener('resize', apply);
      divider.remove();
    }
  };
}

function captureQuery(
  query: string,
  rule?: string,
  ids?: string[],
  options?: { source?: CaptureSource; unmatched?: boolean; package?: string }
): string {
  const params = new URLSearchParams();
  if (query) params.set('q', query);
  if (rule) params.set('rule', rule);
  if (ids?.length) params.set('ids', ids.join(','));
  if (options?.source === 'imported') params.set('source', 'imported');
  if (options?.unmatched) params.set('unmatched', '1');
  if (options?.source === 'imported' && options.package) params.set('package', options.package);
  return params.toString();
}

export function createFetchTransport(): ConsoleTransport {
  const manageToken = typeof document === 'undefined'
    ? ''
    : (document.querySelector('meta[name="jproxy-token"]') as HTMLMetaElement | null)?.content || '';
  const withToken = (init?: RequestInit): RequestInit | undefined =>
    manageToken
      ? {
          ...init,
          headers: { ...(init?.headers as Record<string, string> | undefined), 'x-jproxy-token': manageToken }
        }
      : init;
  async function json<T>(url: string, init?: RequestInit): Promise<T> {
    const response = await fetch(url, withToken(init));
    const text = await response.text();
    let data: unknown = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = { message: text };
    }
    if (!response.ok) {
      const message = (data as { message?: string })?.message || `${response.status} ${response.statusText}`;
      const error = new Error(message) as Error & { validation?: RuleValidation };
      error.validation = (data as { validation?: RuleValidation })?.validation;
      throw error;
    }
    return data as T;
  }
  const jsonInit = (method: string, body?: unknown): RequestInit => ({
    method,
    headers: {
      'content-type': 'application/json',
      ...(manageToken ? { 'x-jproxy-token': manageToken } : {})
    },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  return {
    getStatus: () => json('/api/status'),
    getRules: () => json('/api/rules'),
    saveRules: (raw, values) => json('/api/rules', jsonInit('PUT', { raw, values })),
    validateRules: (raw, values) => json('/api/rules/validate', jsonInit('POST', { raw, values })),
    testPattern: (pattern, url) => json('/api/rules/test', jsonInit('POST', { pattern, url })),
    getOperators: () => json('/api/operators'),
    getPlugins: () => json('/api/plugins'),
    getPluginStatus: () => json('/api/plugins/status'),
    reloadPlugins: async () => {
      await json('/api/plugins/reload', jsonInit('POST', {}));
    },
    getCaptures: (query, rule, source, unmatched, pkg) =>
      json(`/api/captures?${captureQuery(query, rule, undefined, { source, unmatched, package: pkg })}`),
    getCapture: (id) => json(`/api/captures/${id}`),
    deleteCapture: async (id) => json(`/api/captures/${id}`, jsonInit('DELETE')),
    clearCaptures: async (source, pkg) => {
      const params = new URLSearchParams();
      if (source === 'imported') params.set('source', 'imported');
      if (pkg) params.set('package', pkg);
      const suffix = params.toString();
      await json(`/api/captures${suffix ? `?${suffix}` : ''}`, jsonInit('DELETE'));
    },
    importCaptures: async (content, filename) =>
      json('/api/captures/import', jsonInit('POST', { content, filename })),
    exportHar: async (query, rule, ids, options) => {
      const response = await fetch(`/api/export?${captureQuery(query, rule, ids, options)}`, withToken());
      if (!response.ok) throw new Error(`export failed: ${response.status}`);
      return response.blob();
    },
    setSystemProxy: async (address) => {
      await json('/api/system-proxy', jsonInit('POST', { address }));
    },
    setCapturePaused: async (paused) => {
      await json('/api/captures/pause', jsonInit('POST', { paused }));
    },
    getCaInfo: () => json('/api/ca'),
    installCa: () => json('/api/ca/install', jsonInit('POST', {})),
    setMitm: async (enabled) => {
      await json('/api/mitm', jsonInit('POST', { enabled }));
    },
    subscribeEvents: (listener) => {
      if (typeof EventSource === 'undefined') return () => undefined;
      const source = new EventSource(`/api/events${manageToken ? `?token=${encodeURIComponent(manageToken)}` : ''}`);
      const onEvent = (event: Event): void => {
        try {
          listener(JSON.parse((event as MessageEvent<string>).data) as ConsoleEvent);
        } catch {
          /* 忽略畸形推送 */
        }
      };
      const onError = (): void => {
        // 连接失败时关闭自动重连，交回轮询兜底。
        listener({ type: 'status', disconnected: true });
        source.close();
      };
      for (const type of ['captures', 'status', 'rules']) source.addEventListener(type, onEvent);
      source.addEventListener('error', onError);
      return () => {
        for (const type of ['captures', 'status', 'rules']) source.removeEventListener(type, onEvent);
        source.removeEventListener('error', onError);
        source.close();
      };
    }
  };
}

type ViewName = 'overview' | 'rules' | 'captures' | 'plugins' | 'docs';

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}

function statusClass(code: number): string {
  return code >= 500 ? 's5' : code >= 400 ? 's4' : code >= 300 ? 's3' : code >= 200 ? 's2' : '';
}

function clipText(text: string, max = 4000): string {
  if (!text) return '（无）';
  return text.length > max ? `${text.slice(0, max)}\n… (truncated)` : text;
}

function formatHeaders(headers: Record<string, string>): string {
  const entries = Object.entries(headers || {});
  return entries.length ? entries.map(([key, value]) => `${key}: ${value}`).join('\n') : '（无）';
}

type CaptureColumnKey =
  | 'method' | 'status' | 'url' | 'host' | 'path' | 'target' | 'targetHost' | 'targetIp' | 'targetPort'
  | 'clientIp' | 'clientPort' | 'protocol' | 'httpVersion' | 'type' | 'size' | 'reqSize'
  | 'time' | 'dns' | 'connect' | 'firstByte' | 'rules' | 'websocket' | 'start';

const CAPTURE_COLUMN_KEYS: CaptureColumnKey[] = [
  'method', 'status', 'url', 'host', 'path', 'target', 'targetHost', 'targetIp', 'targetPort',
  'clientIp', 'clientPort', 'protocol', 'httpVersion', 'type', 'size', 'reqSize',
  'time', 'dns', 'connect', 'firstByte', 'rules', 'websocket', 'start'
];
const DEFAULT_CAPTURE_COLUMNS: CaptureColumnKey[] = ['method', 'status', 'url', 'type', 'size', 'time'];
const CAPTURE_COLUMNS_STORAGE = 'jproxy.captureColumns';
const CAPTURE_COLUMN_WIDTHS_STORAGE = 'jproxy.captureColumnWidths';
const CAPTURE_COLUMN_MIN_WIDTH = 44;
const CAPTURE_COLUMN_MAX_WIDTH = 1600;
const CAPTURE_COLUMN_DEFAULT_WIDTHS: Partial<Record<CaptureColumnKey, number>> = {
  method: 72, status: 64, url: 420, host: 180, path: 260, target: 240,
  targetHost: 160, targetIp: 120, targetPort: 90, clientIp: 120, clientPort: 90,
  protocol: 76, httpVersion: 92, type: 90, size: 84, reqSize: 84,
  time: 76, dns: 68, connect: 68, firstByte: 80, rules: 180, websocket: 76, start: 92
};

type CaptureColumnWidths = Partial<Record<CaptureColumnKey, number>>;

function loadCaptureColumnWidths(): CaptureColumnWidths {
  try {
    const raw = storageGet(CAPTURE_COLUMN_WIDTHS_STORAGE);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const result: CaptureColumnWidths = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (
        CAPTURE_COLUMN_KEYS.includes(key as CaptureColumnKey) &&
        typeof value === 'number' &&
        Number.isFinite(value) &&
        value >= CAPTURE_COLUMN_MIN_WIDTH &&
        value <= CAPTURE_COLUMN_MAX_WIDTH
      ) {
        result[key as CaptureColumnKey] = value;
      }
    }
    return result;
  } catch {
    return {};
  }
}

function saveCaptureColumnWidths(widths: CaptureColumnWidths): void {
  storageSet(CAPTURE_COLUMN_WIDTHS_STORAGE, JSON.stringify(widths));
}

/** 按持久化宽度渲染列；容器有空余时把剩余空间补给 url（或最宽列），保证表格铺满视野 */
function resolveCaptureColumnWidths(keys: CaptureColumnKey[], available: number): Map<CaptureColumnKey, number> {
  const stored = loadCaptureColumnWidths();
  const widths = new Map<CaptureColumnKey, number>();
  let sum = 0;
  for (const key of keys) {
    const width = stored[key] ?? CAPTURE_COLUMN_DEFAULT_WIDTHS[key] ?? 110;
    widths.set(key, width);
    sum += width;
  }
  // 用户显式调整过全部可见列宽后不再自动补齐，避免拖动后弹回原宽度
  const explicit = keys.every((key) => stored[key] !== undefined);
  if (!explicit && sum < available && keys.length) {
    const flex = keys.includes('url')
      ? 'url'
      : keys.reduce((best, key) => ((widths.get(key) || 0) > (widths.get(best) || 0) ? key : best), keys[0]);
    widths.set(flex, (widths.get(flex) || 0) + (available - sum));
  }
  return widths;
}

function loadCaptureColumns(): CaptureColumnKey[] {
  try {
    const raw = storageGet(CAPTURE_COLUMNS_STORAGE);
    if (raw) {
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed)) {
        const valid = parsed.filter((key): key is CaptureColumnKey => CAPTURE_COLUMN_KEYS.includes(key as CaptureColumnKey));
        if (valid.length) return valid;
      }
    }
  } catch {
    /* 隐私模式下 localStorage 不可用时使用默认列 */
  }
  return DEFAULT_CAPTURE_COLUMNS.slice();
}

function saveCaptureColumns(keys: CaptureColumnKey[]): void {
  storageSet(CAPTURE_COLUMNS_STORAGE, JSON.stringify(keys));
}

function targetUrlOf(item: CaptureSummary): string {
  return item.upstreamUrl || item.url;
}

function targetPortOf(item: CaptureSummary): number | undefined {
  if (item.targetPort) return item.targetPort;
  try {
    const url = new URL(targetUrlOf(item));
    return Number(url.port) || (url.protocol === 'https:' || url.protocol === 'wss:' ? 443 : 80);
  } catch {
    return undefined;
  }
}

function columnText(key: CaptureColumnKey, item: CaptureSummary): string {
  switch (key) {
    case 'method':
      return item.method;
    case 'status':
      return item.error ? 'ERR' : String(item.statusCode || '—');
    case 'url':
      return item.url;
    case 'host':
      return item.host;
    case 'path':
      return item.path;
    case 'target':
      return targetUrlOf(item);
    case 'targetHost':
      try {
        return new URL(targetUrlOf(item)).host;
      } catch {
        return item.host;
      }
    case 'targetIp':
      return item.targetIp || '—';
    case 'targetPort':
      return targetPortOf(item) ? String(targetPortOf(item)) : '—';
    case 'clientIp':
      return item.remoteIp || '—';
    case 'clientPort':
      return item.clientPort ? String(item.clientPort) : '—';
    case 'protocol':
      return item.upstreamUrl ? item.upstreamUrl.split('://')[0] : item.isHttps ? 'https' : 'http';
    case 'httpVersion':
      return item.httpVersion || '—';
    case 'type':
      return item.mimeType.split(';')[0].replace(/^application\/(json|javascript)$/, '$1').trim() || (item.isHttps ? 'https' : 'http');
    case 'size':
      return formatSize(item.resBodySize);
    case 'reqSize':
      return formatSize(item.reqBodySize);
    case 'time':
      return `${item.timing?.duration ?? 0} ms`;
    case 'dns':
      return `${item.timing?.dns ?? 0} ms`;
    case 'connect':
      return `${item.timing?.connect ?? 0} ms`;
    case 'firstByte':
      return `${item.timing?.firstByte ?? 0} ms`;
    case 'rules':
      return item.matchedRules[0] || '—';
    case 'websocket':
      return item.isWebSocket ? 'WS' : '—';
    case 'start':
      return new Date(item.startedAt).toLocaleTimeString();
  }
}

/** 把静态节点的 data-i18n / data-i18n-placeholder / data-i18n-title 更新为当前语言 */
function applyI18n(scope: HTMLElement): void {
  scope.querySelectorAll<HTMLElement>('[data-i18n]').forEach((node) => {
    node.textContent = t(node.dataset.i18n!);
  });
  scope.querySelectorAll<HTMLInputElement>('[data-i18n-placeholder]').forEach((node) => {
    node.placeholder = t(node.dataset.i18nPlaceholder!);
  });
  scope.querySelectorAll<HTMLElement>('[data-i18n-title]').forEach((node) => {
    node.title = t(node.dataset.i18nTitle!);
  });
}

export interface ConsoleAppOptions {
  transport: ConsoleTransport;
  /** 紧凑模式（VSCode webview）：隐藏侧边栏文字、使用顶部标签 */
  compact?: boolean;
  /** 外部提供的保存实现（VSCode 直接写文件） */
  onSaveRules?: (raw: string) => Promise<void>;
  /** 提供后右键菜单显示「引用到 AI 对话」，VSCode webview 通过消息桥实现 */
  onSendToAi?: (text: string) => void | Promise<void>;
}

export function mountConsole(root: HTMLElement, options: ConsoleAppOptions): { destroy(): void } {
  const { transport, compact } = options;
  let view: ViewName = 'rules';
  let operators: OperatorRef[] = [];
  let rulesRaw = '';
  let rulesValues: Record<string, string> = {};
  let issues: RuleIssue[] = [];
  let selectedId: string | undefined;
  let captures: CaptureSummary[] = [];
  let ruleOptions: RuleOption[] = [];
  let selectedRule = '';
  let captureSource: CaptureSource = 'live';
  let capturePackage = '';
  let selectedUnmatched = false;
  let captureTabMode: 'all' | 'rules' = storageGet('jproxy.captureTabGroup') === 'rules' ? 'rules' : 'all';
  let activeCaptureTab = 'all';
  let liveRuleFacets: CaptureRuleFacet[] = [];
  let liveUnmatchedCount = 0;
  let liveMatching = 0;
  let importedTotal = 0;
  let importTabs: CaptureImportTab[] = [];
  let captureColumns = loadCaptureColumns();
  let paused = readPausePreference();
  let liveEvents = false;
  let lastEventAt = 0;
  let systemProxyTouched = false;
  let rulesSplitter: ReturnType<typeof createSplitter> | undefined;
  let capturesSplitter: ReturnType<typeof createSplitter> | undefined;
  let pollTimer: ReturnType<typeof setInterval> | undefined;
  let searchTimer: ReturnType<typeof setTimeout> | undefined;
  let toastTimer: ReturnType<typeof setTimeout> | undefined;
  let valuesValidateTimer: ReturnType<typeof setTimeout> | undefined;

  root.innerHTML = '';
  const app = el('div', compact ? 'app compact' : 'app');
  root.appendChild(app);

  // ───── 顶栏 ─────
  const topbar = el('header', 'topbar');
  const brand = el('div', 'brand');
  brand.append(el('span', 'brand-logo', 'J'), el('span', undefined, 'jProxy'), el('small', undefined, 'rule-driven network debugger'));
  const spacer = el('span', 'spacer');
  const proxyPill = el('span', 'pill');
  proxyPill.append(el('span', 'dot'), el('span', undefined, t('topbar.proxy')));
  const capturePill = el('span', 'pill');
  capturePill.append(el('span', 'dot'), el('span', undefined, t('topbar.captures', { n: 0 })));
  const caBtn = el('button', 'btn sm top-tool', t('topbar.installCa')) as HTMLButtonElement;
  caBtn.style.display = transport.installCa ? '' : 'none';
  caBtn.title = t('topbar.installCa');
  caBtn.addEventListener('click', () => {
    if (!transport.installCa) return;
    void transport.installCa().then((result) => {
      if (!result) return;
      toast(result.message || t('detail.caResultOk'), result.ok ? 'ok' : 'error');
      if (typeof result.trusted === 'boolean' && caInfoCache) {
        caInfoCache = { ...caInfoCache, trusted: result.trusted };
      } else if (typeof result.trusted === 'boolean') {
        caInfoCache = undefined; // 下次打开详情时重新读取真实信任状态
      }
      if (selectedId && currentDetail?.method === 'CONNECT') renderDetail();
    }).catch((err) => toast((err as Error).message, 'error'));
  });
  const langBtn = el('button', 'btn sm top-tool') as HTMLButtonElement;
  langBtn.addEventListener('click', () => toggleLocale());
  const themeBtn = el('button', 'btn sm top-tool') as HTMLButtonElement;
  themeBtn.addEventListener('click', () => toggleMode());
  topbar.append(brand, spacer, capturePill, proxyPill, caBtn, langBtn, themeBtn);
  app.appendChild(topbar);

  function syncTools(): void {
    caBtn.textContent = t('topbar.installCa');
    caBtn.title = t('topbar.installCa');
    langBtn.textContent = LOCALE_LABELS[getLocale()];
    langBtn.title = hasExplicitLocale() ? t('common.language') : t('common.followSystem');
    const mode = getMode();
    const icon = mode === 'auto' ? '◐' : getResolvedMode() === 'dark' ? '☾' : '☀';
    const label = mode === 'auto'
      ? t(compact ? 'common.editor' : 'common.system')
      : t(mode === 'dark' ? 'common.dark' : 'common.light');
    themeBtn.textContent = `${icon} ${label}`;
    themeBtn.title = mode === 'auto'
      ? t(compact ? 'common.followEditor' : 'common.followSystem')
      : t('common.theme');
  }
  syncTools();

  // ───── 系统代理快捷控制（仅传输层支持时显示） ─────
  // 浏览器控制台走 /api/system-proxy；该端点在不支持的宿主会返回 501，届时 toast 展示原因。
  const systemProxyBar = el('div', 'system-proxy-bar');
  const systemProxyInput = el('input', 'field') as HTMLInputElement;
  systemProxyInput.placeholder = t('overview.systemProxyAddress');
  systemProxyInput.setAttribute('data-i18n-placeholder', 'overview.systemProxyAddress');
  const systemProxyApply = el('button', 'btn sm primary', t('overview.systemProxyApply')) as HTMLButtonElement;
  systemProxyApply.setAttribute('data-i18n', 'overview.systemProxyApply');
  const systemProxyDisable = el('button', 'btn sm', t('overview.systemProxyDisable')) as HTMLButtonElement;
  systemProxyDisable.setAttribute('data-i18n', 'overview.systemProxyDisable');
  const systemProxyHint = el('span', 'sub', t('overview.systemProxyHint'));
  systemProxyHint.setAttribute('data-i18n', 'overview.systemProxyHint');
  systemProxyBar.append(systemProxyInput, systemProxyApply, systemProxyDisable, systemProxyHint);
  systemProxyBar.style.display = transport.setSystemProxy ? '' : 'none';
  systemProxyInput.addEventListener('input', () => (systemProxyTouched = true));
  async function applySystemProxy(address: string | null): Promise<void> {
    if (!transport.setSystemProxy) return;
    try {
      await transport.setSystemProxy(address);
      toast(t(address ? 'overview.systemProxyApplied' : 'overview.systemProxyDisabled'), 'ok');
      void refreshStatus();
    } catch (err) {
      toast((err as Error).message, 'error');
    }
  }
  systemProxyApply.addEventListener('click', () => {
    const address = systemProxyInput.value.trim();
    if (address) void applySystemProxy(address);
  });
  systemProxyDisable.addEventListener('click', () => void applySystemProxy(null));

  // ───── 侧栏 ─────
  const sidebar = el('nav', 'sidebar');
  const navItems: Array<{ view: ViewName; icon: string; key: string }> = [
    { view: 'overview', icon: '◎', key: 'nav.overview' },
    { view: 'rules', icon: '✎', key: 'nav.rules' },
    { view: 'captures', icon: '⇄', key: 'nav.captures' },
    { view: 'plugins', icon: '⊕', key: 'nav.plugins' },
    { view: 'docs', icon: '?', key: 'nav.docs' }
  ];
  const navAnchors = new Map<ViewName, HTMLAnchorElement>();
  for (const item of navItems) {
    const anchor = el('a');
    anchor.href = '#';
    const label = el('span', 'label', t(item.key));
    label.setAttribute('data-i18n', item.key);
    anchor.append(el('span', 'ico', item.icon), label);
    anchor.addEventListener('click', (event) => {
      event.preventDefault();
      switchView(item.view);
    });
    navAnchors.set(item.view, anchor);
    sidebar.appendChild(anchor);
  }
  const foot = el('div', 'foot');
  sidebar.appendChild(foot);
  function renderFoot(): void {
    foot.innerHTML = `${t('sidebar.rulesFile')} <code id="rules-path"></code><br>${t('sidebar.save')}：<b>⌘/Ctrl+S</b> · ${t('sidebar.comment')}：<b>⌘/Ctrl+/</b>`;
  }
  renderFoot();
  app.appendChild(sidebar);

  // ───── 主区 ─────
  const main = el('main', 'main');
  app.appendChild(main);
  const views = new Map<ViewName, HTMLElement>();
  for (const name of navItems.map((item) => item.view)) {
    const section = el('section', `view view-${name}`);
    views.set(name, section);
    main.appendChild(section);
  }

  function switchView(next: ViewName): void {
    view = next;
    for (const [name, section] of views) section.classList.toggle('active', name === next);
    for (const [name, anchor] of navAnchors) anchor.classList.toggle('active', name === next);
    if (next === 'captures') {
      capturesSplitter?.apply();
      void refreshCaptures();
    }
    if (next === 'rules') rulesSplitter?.apply();
    if (next === 'plugins') void refreshPlugins();
    if (next === 'overview') void refreshStatus();
    if (next === 'docs') renderDocs();
  }

  function toast(message: string, kind: '' | 'ok' | 'error' = ''): void {
    let node = root.querySelector('.toast') as HTMLElement | null;
    if (!node) {
      node = el('div', 'toast');
      root.appendChild(node);
    }
    node.className = `toast show ${kind}`;
    node.textContent = message;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => node?.classList.remove('show'), 2600);
  }

  function head(titleKey: string, subtitleKey: string, ...controls: HTMLElement[]): HTMLElement {
    const bar = el('div', 'view-head');
    const h = el('h1', undefined, t(titleKey));
    h.setAttribute('data-i18n', titleKey);
    const sub = el('span', 'sub', t(subtitleKey));
    sub.setAttribute('data-i18n', subtitleKey);
    bar.append(h, sub, el('span', 'spacer'), ...controls);
    return bar;
  }

  /** 抓包页省空间：标题和操作控件同一行，不显示冗长副标题 */
  function headCompact(titleKey: string, ...controls: HTMLElement[]): HTMLElement {
    const bar = el('div', 'view-head compact-head');
    const h = el('h1', undefined, t(titleKey));
    h.setAttribute('data-i18n', titleKey);
    bar.append(h, ...controls);
    return bar;
  }

  // ───── 概览 ─────
  const overview = views.get('overview')!;
  overview.appendChild(head('overview.title', 'overview.subtitle'));
  {
    const body = el('div', 'view-body');
    body.style.display = 'block';
    body.style.overflow = 'auto';
    const grid = el('div', 'overview');
    grid.id = 'overview-grid';
    const howto = el('div', 'howto');
    function renderHowto(): void {
      howto.innerHTML = `<h2>${t('overview.quickStart')}</h2><pre><code>${escapeHtml(t('overview.quickStartCode'))}</code></pre>
<h2>${t('overview.syntax')}</h2><pre><code>${escapeHtml(t('overview.syntaxCode'))}</code></pre>
<p>${t('overview.priority')}</p>`;
    }
    renderHowto();
    body.append(grid, systemProxyBar, howto);
    overview.appendChild(body);
    // 语言切换时只重绘这块静态文档，不触碰编辑器
    subscribeLocale(renderHowto);
  }

  let mitmEnabled: boolean | undefined;
  let caInfoCache: CaInfo | undefined;

  async function refreshStatus(): Promise<void> {
    try {
      const status = await transport.getStatus();
      const nextMitm = typeof status.mitm === 'boolean' ? (status.mitm as boolean) : undefined;
      if (nextMitm !== mitmEnabled) {
        mitmEnabled = nextMitm;
        if (selectedId && currentDetail?.method === 'CONNECT') renderDetail();
      }
      const port = Number(status.port || 0);
      proxyPill.classList.toggle('on', port > 0);
      proxyPill.lastElementChild!.textContent = port > 0 ? t('topbar.proxyOn', { port }) : t('topbar.proxyOff');
      if (transport.setSystemProxy && status.systemProxySupported === false) {
        systemProxyBar.style.display = 'none';
      }
      if (systemProxyBar.style.display !== 'none' && !systemProxyTouched && port > 0) {
        systemProxyInput.value = `127.0.0.1:${port}`;
      }
      if (typeof status.capturesPaused === 'boolean' && status.capturesPaused !== paused) {
        paused = status.capturesPaused;
        writePausePreference(paused);
        syncPause();
      }
      const total = Number(status.captures || 0);
      capturePill.lastElementChild!.textContent = t('topbar.captures', { n: total });
      const grid = overview.querySelector('#overview-grid');
      if (grid) {
        grid.innerHTML = '';
        const stats: Array<[string, string, string]> = [
          [t('overview.stats.port'), port > 0 ? String(port) : '—', port > 0 ? 'ok' : ''],
          // 共享端口时控制台与代理同端口，不再重复展示
          ...(status.sharedPort ? [] : [[t('overview.stats.managePort'), String(status.managePort || '—'), ''] as [string, string, string]]),
          ...(Number(status.h2Port || 0) > 0 ? [[t('overview.stats.h2Port'), String(status.h2Port), ''] as [string, string, string]] : []),
          [t('overview.stats.rules'), String(status.rules ?? 0), ''],
          [t('overview.stats.captures'), String(total), '']
        ];
        for (const [label, value, cls] of stats) {
          const card = el('div', 'stat');
          card.append(el('div', 'label', label), el('div', `value ${cls}`, value));
          grid.appendChild(card);
        }
        if (status.pid) {
          const card = el('div', 'stat');
          card.append(el('div', 'label', t('overview.stats.pid')), el('div', 'value', String(status.pid)));
          grid.appendChild(card);
        }
      }
      const pathNode = foot.querySelector('#rules-path');
      if (pathNode && typeof status.rulesFile === 'string') pathNode.textContent = status.rulesFile;
    } catch {
      proxyPill.lastElementChild!.textContent = t('topbar.disconnected');
    }
  }

  // ───── 规则 ─────
  const rulesView = views.get('rules')!;
  const saveBtn = el('button', 'btn primary', t('rules.save')) as HTMLButtonElement;
  saveBtn.setAttribute('data-i18n', 'rules.save');
  const reloadBtn = el('button', 'btn', t('rules.reload')) as HTMLButtonElement;
  reloadBtn.setAttribute('data-i18n', 'rules.reload');
  rulesView.appendChild(head('rules.title', 'rules.subtitle', reloadBtn, saveBtn));
  const rulesLayout = el('div', 'rules-layout');
  const rulesMain = el('div', 'rules-main');
  const ruleTabs = el('div', 'rule-tabs');
  const tabSimple = el('button', 'active', t('rules.tabSimple'));
  tabSimple.setAttribute('data-i18n', 'rules.tabSimple');
  const tabAdvanced = el('button', undefined, t('rules.tabAdvanced'));
  tabAdvanced.setAttribute('data-i18n', 'rules.tabAdvanced');
  ruleTabs.append(tabSimple, tabAdvanced);
  const simpleHost = el('div', 'simple-host');
  simpleHost.style.display = 'none';
  const advancedHost = el('div');
  advancedHost.style.cssText = 'flex:1;min-height:0;display:flex';
  const editorHost = el('div');
  editorHost.style.cssText = 'flex:1;min-height:0;display:flex';
  advancedHost.appendChild(editorHost);
  const rulesStatus = el('div', 'rules-status');
  const statusText = el('span');
  const statusHint = el('span');
  function renderStatusHint(): void {
    statusHint.innerHTML = `${t('rules.autocomplete')}<kbd>Tab</kbd> ${t('rules.confirm')} · ${t('rules.saveHint')}<kbd>⌘S</kbd>`;
  }
  renderStatusHint();
  rulesStatus.append(statusText, el('span', 'spacer'), statusHint);
  rulesMain.append(ruleTabs, simpleHost, advancedHost, rulesStatus);
  const rulesSide = el('div', 'rules-side');
  const sideTabs = el('div', 'side-tabs');
  const tabIssues = el('button', 'active', t('rules.tabIssues'));
  tabIssues.setAttribute('data-i18n', 'rules.tabIssues');
  const tabOps = el('button', undefined, t('rules.tabOps'));
  tabOps.setAttribute('data-i18n', 'rules.tabOps');
  const tabValues = el('button', undefined, t('rules.tabValues'));
  tabValues.setAttribute('data-i18n', 'rules.tabValues');
  sideTabs.append(tabIssues, tabOps, tabValues);
  const sidePanel = el('div', 'side-panel');
  rulesSide.append(sideTabs, sidePanel);
  rulesLayout.append(rulesMain, rulesSide);
  rulesView.appendChild(rulesLayout);
  rulesSplitter = createSplitter(rulesLayout, rulesSide, 'jproxy.rulesSplit', 0.28, 'right');

  let editor: ReturnType<typeof createRuleEditor> | undefined;
  let simpleEditor: ReturnType<typeof createSimpleRuleEditor> | undefined;
  let valuesArea: HTMLTextAreaElement | undefined;
  let sideTab: 'issues' | 'ops' | 'values' = 'issues';
  let ruleMode: 'simple' | 'advanced' = 'simple';

  function setRuleMode(next: 'simple' | 'advanced'): void {
    ruleMode = next;
    tabSimple.classList.toggle('active', next === 'simple');
    tabAdvanced.classList.toggle('active', next === 'advanced');
    simpleHost.style.display = next === 'simple' ? '' : 'none';
    advancedHost.style.display = next === 'advanced' ? 'flex' : 'none';
    if (next === 'simple') simpleEditor?.setValue(editor?.getValue() ?? rulesRaw);
    else if (editor && simpleEditor && editor.getValue() !== simpleEditor.getValue()) editor.setValue(simpleEditor.getValue());
  }
  tabSimple.addEventListener('click', () => setRuleMode('simple'));
  tabAdvanced.addEventListener('click', () => setRuleMode('advanced'));

  function renderSide(): void {
    tabIssues.classList.toggle('active', sideTab === 'issues');
    tabOps.classList.toggle('active', sideTab === 'ops');
    tabValues.classList.toggle('active', sideTab === 'values');
    sidePanel.innerHTML = '';
    if (sideTab === 'issues') {
      if (!issues.length) {
        sidePanel.appendChild(el('div', 'issue-empty', t('rules.noIssues')));
      }
      for (const issue of issues) {
        const node = el('div', `issue ${issue.severity}`);
        node.append(
          el('div', 'meta', `${t('rules.issueLine', { line: issue.line })} · ${t(issue.severity === 'error' ? 'rules.error' : 'rules.warning')}`),
          el('div', 'msg', localized(issue.message, issue.messageEn))
        );
        node.addEventListener('click', () => editor?.goToLine(issue.line));
        sidePanel.appendChild(node);
      }
      return;
    }
    if (sideTab === 'ops') {
      const docsBtn = el('button', 'btn sm docs-shortcut', t('docs.openBtn'));
      docsBtn.addEventListener('click', () => switchView('docs'));
      sidePanel.appendChild(docsBtn);
      const groups: Array<[string, string[]]> = [
        [t('rules.reqPhase'), ['target', 'excludeFilter', 'host', 'realIp', 'proxy', 'method', 'urlParams', 'reqHeaders', 'reqBody', 'reqReplace', 'redirect', 'file', 'log', 'script']],
        [t('rules.resPhase'), ['resHeaders', 'resCookies', 'resBody', 'resReplace', 'statusCode', 'cache', 'disableCache', 'delay']]
      ];
      for (const [title, names] of groups) {
        const group = el('div', 'op-group');
        group.appendChild(el('h3', undefined, title));
        for (const name of names) {
          const ref = operators.find((item) => item.name === name);
          if (!ref) continue;
          const card = el('div', 'op-card');
          card.title = t('rules.copyExample');
          card.append(el('code', undefined, opSyntax(ref)), el('div', 'desc', opDescription(ref)), el('div', 'ex', ref.example));
          card.addEventListener('click', () => {
            navigator.clipboard?.writeText(ref.example);
            toast(t('rules.copied', { example: ref.example }));
          });
          group.appendChild(card);
        }
        sidePanel.appendChild(group);
      }
      return;
    }
    sidePanel.classList.add('values-area');
    const hint = el('p', 'sub', t('rules.valuesHint'));
    hint.style.margin = '0 0 8px';
    valuesArea = document.createElement('textarea');
    valuesArea.spellcheck = false;
    valuesArea.value = JSON.stringify(rulesValues, null, 2);
    valuesArea.addEventListener('input', () => {
      try {
        rulesValues = JSON.parse(valuesArea!.value || '{}');
        valuesArea!.style.borderColor = '';
      } catch {
        valuesArea!.style.borderColor = 'var(--jp-danger)';
        return;
      }
      // values 里的键也能满足 {name} 引用，编辑后重新校验但不重建面板（避免丢失输入焦点）
      clearTimeout(valuesValidateTimer);
      valuesValidateTimer = setTimeout(() => {
        void transport
          .validateRules(editor?.getValue() ?? rulesRaw, rulesValues)
          .then((result) => {
            applyIssues(localizeIssues(result.issues));
            editor?.setIssues(issues);
          })
          .catch(() => undefined);
      }, 250);
    });
    sidePanel.append(hint, valuesArea);
  }

  for (const [tab, name] of [[tabIssues, 'issues'], [tabOps, 'ops'], [tabValues, 'values']] as const) {
    tab.addEventListener('click', () => {
      sideTab = name;
      renderSide();
    });
  }

  /** 若规则文件仍是未修改的默认模板，按当前界面语言切换显示（不自动写回文件） */
  function displayRaw(raw: string): string {
    const zh = defaultRulesComment('zh-CN');
    const en = defaultRulesComment('en-US');
    if (raw === zh || raw === en) return getLocale() === 'en-US' ? en : zh;
    return raw;
  }

  async function loadRules(): Promise<void> {
    const data = await transport.getRules();
    rulesRaw = displayRaw(data.raw);
    rulesValues = data.values || {};
    ruleOptions = data.rules || [];
    issues = localizeIssues(data.validation.issues);
    if (editor) {
      editor.setValue(rulesRaw);
      editor.setIssues(issues);
    }
    if (ruleMode === 'simple') simpleEditor?.setValue(rulesRaw);
    renderSide();
  }

  async function saveRules(): Promise<void> {
    const raw = editor?.getValue() ?? rulesRaw;
    const validation = await transport.validateRules(raw, rulesValues);
    issues = localizeIssues(validation.issues);
    editor?.setIssues(issues);
    renderSide();
    if (!validation.ok) {
      toast(t('rules.errorsUnsaved', { n: validation.issues.filter((issue) => issue.severity === 'error').length }), 'error');
      return;
    }
    try {
      if (options.onSaveRules) {
        await options.onSaveRules(raw);
      } else {
        await transport.saveRules(raw, rulesValues);
      }
      rulesRaw = raw;
      toast(t('rules.saved'), 'ok');
      void refreshStatus();
    } catch (err) {
      toast((err as Error).message, 'error');
      if ((err as Error & { validation?: RuleValidation }).validation) {
        issues = localizeIssues((err as Error & { validation: RuleValidation }).validation!.issues);
        editor?.setIssues(issues);
        renderSide();
      }
    }
  }

  function applyIssues(next: RuleIssue[]): void {
    issues = next;
    const errors = next.filter((issue) => issue.severity === 'error').length;
    const warnings = next.length - errors;
    statusText.innerHTML = '';
    statusText.append(
      el('span', errors ? 'err' : 'ok', errors ? t('rules.nErrors', { n: errors }) : t('rules.valid')),
      errors || warnings ? el('span', warnings ? 'warn' : '', warnings ? t('rules.nWarnings', { n: warnings }) : '') : (el('span') as HTMLElement)
    );
    if (sideTab === 'issues') renderSide();
  }

  saveBtn.addEventListener('click', () => void saveRules());
  reloadBtn.addEventListener('click', () => {
    void loadRules().then(() => toast(t('rules.reloaded')));
  });

  // ───── 抓包 ─────
  const capturesView = views.get('captures')!;
  const columnsBtn = el('button', 'btn', t('columns.title')) as HTMLButtonElement;
  columnsBtn.setAttribute('data-i18n', 'columns.title');
  const columnsMenu = el('div', 'column-menu');
  columnsMenu.style.display = 'none';
  root.appendChild(columnsMenu);
  const importFileInput = el('input') as HTMLInputElement;
  importFileInput.type = 'file';
  importFileInput.accept = '.har,.json,application/json,application/har+json';
  importFileInput.multiple = true;
  importFileInput.style.display = 'none';
  root.appendChild(importFileInput);
  const searchInput = el('input', 'field search') as HTMLInputElement;
  searchInput.placeholder = t('captures.searchPlaceholder');
  searchInput.setAttribute('data-i18n-placeholder', 'captures.searchPlaceholder');
  const clearBtn = el('button', 'btn danger', t('captures.clear')) as HTMLButtonElement;
  clearBtn.setAttribute('data-i18n', 'captures.clear');
  clearBtn.title = t('captures.clearShortcut');
  clearBtn.setAttribute('data-i18n-title', 'captures.clearShortcut');
  clearBtn.setAttribute('aria-keyshortcuts', 'Control+X');
  const filterToggleBtn = el('button', 'btn', t('captures.filters')) as HTMLButtonElement;
  filterToggleBtn.setAttribute('data-i18n', 'captures.filters');
  const exportToggleBtn = el('button', 'btn', t('captures.export')) as HTMLButtonElement;
  exportToggleBtn.setAttribute('data-i18n', 'captures.export');
  const exportMenu = el('div', 'column-menu');
  exportMenu.style.display = 'none';
  root.appendChild(exportMenu);
  const exportBtn = el('button', 'btn', 'HAR') as HTMLButtonElement;
  const exportJsonBtn = el('button', 'btn sm', 'JSON') as HTMLButtonElement;
  const exportCsvBtn = el('button', 'btn sm', 'CSV') as HTMLButtonElement;
  const exportCurlBtn = el('button', 'btn sm', 'cURL') as HTMLButtonElement;
  for (const [button, key] of [
    [exportJsonBtn, 'captures.exportJson'],
    [exportCsvBtn, 'captures.exportCsv'],
    [exportCurlBtn, 'captures.exportCurl']
  ] as const) {
    button.title = t(key);
    button.setAttribute('data-i18n-title', key);
  }
  exportMenu.append(exportBtn, exportJsonBtn, exportCsvBtn, exportCurlBtn);
  const pauseBtn = el('button', 'btn', t('captures.pause')) as HTMLButtonElement;
  const importBtn = el('button', 'btn', t('captures.import')) as HTMLButtonElement;
  importBtn.setAttribute('data-i18n', 'captures.import');
  importBtn.title = t('captures.importHint');
  importBtn.setAttribute('data-i18n-title', 'captures.importHint');
  capturesView.appendChild(headCompact(
    'captures.title', columnsBtn, searchInput, filterToggleBtn, pauseBtn, importBtn, exportToggleBtn, clearBtn
  ));

  // 抓包 TAB：默认只有「全部」；可切换为按命中规则分组（未命中 + 规则 TAB），导入包各自一个 TAB
  const captureTabBar = el('div', 'capture-tab-bar');
  const captureTabs = el('div', 'capture-tabs');
  const tabGroupToggle = el('button', 'btn sm tab-group-toggle', t('captures.groupByRule')) as HTMLButtonElement;
  tabGroupToggle.title = t('captures.groupByRuleHint');
  tabGroupToggle.setAttribute('data-i18n-title', 'captures.groupByRuleHint');
  tabGroupToggle.addEventListener('click', () => setCaptureTabMode(captureTabMode === 'rules' ? 'all' : 'rules'));
  captureTabBar.append(captureTabs, tabGroupToggle);
  capturesView.appendChild(captureTabBar);
  let importBusy = false;

  function parseCaptureTab(key: string): { source: CaptureSource; rule: string; unmatched: boolean; package: string } {
    if (key.startsWith('import:')) return { source: 'imported', rule: '', unmatched: false, package: key.slice(7) };
    if (key === 'unmatched') return { source: 'live', rule: '', unmatched: true, package: '' };
    if (key.startsWith('rule:')) return { source: 'live', rule: key.slice(5), unmatched: false, package: '' };
    return { source: 'live', rule: '', unmatched: false, package: '' };
  }

  /** 当前模式下实时抓包的默认 TAB：全部模式=全部；规则模式=首个规则（无则未命中） */
  function defaultLiveTabKey(): string {
    if (captureTabMode === 'all') return 'all';
    return liveRuleFacets.length ? `rule:${liveRuleFacets[0].rule}` : 'unmatched';
  }

  function setCaptureTabMode(mode: 'all' | 'rules'): void {
    if (captureTabMode === mode) return;
    captureTabMode = mode;
    storageSet('jproxy.captureTabGroup', mode);
    syncTabGroupToggle();
    if (captureSource === 'imported') {
      renderCaptureTabs();
      return;
    }
    if (mode === 'all') {
      if (activeCaptureTab !== 'all') selectCaptureTab('all');
      else renderCaptureTabs();
    } else {
      const target = defaultLiveTabKey();
      if (activeCaptureTab !== target) selectCaptureTab(target);
      else renderCaptureTabs();
    }
  }

  function syncTabGroupToggle(): void {
    tabGroupToggle.classList.toggle('active', captureTabMode === 'rules');
    tabGroupToggle.textContent = t(captureTabMode === 'rules' ? 'captures.groupByRuleOn' : 'captures.groupByRule');
    tabGroupToggle.title = t('captures.groupByRuleHint');
  }

  function renderCaptureTabs(): void {
    captureTabs.innerHTML = '';
    const tabs: Array<{ key: string; label: string; title?: string; count?: number; imported?: boolean }> = [];
    if (captureTabMode === 'all') {
      tabs.push({ key: 'all', label: t('captures.tabAll'), count: liveMatching });
    } else {
      for (const facet of liveRuleFacets) {
        tabs.push({ key: `rule:${facet.rule}`, label: facet.rule, title: facet.rule, count: facet.count });
      }
      tabs.push({ key: 'unmatched', label: t('captures.tabUnmatched'), count: liveUnmatchedCount });
    }
    // 每个导入包（文件名）一个 TAB；未导入前不显示
    for (const pkg of importTabs) {
      tabs.push({
        key: `import:${pkg.name}`,
        label: pkg.name,
        title: `${t('captures.tabImportedHint')} · ${pkg.name}`,
        count: pkg.count,
        imported: true
      });
    }
    // 当前激活的规则 TAB 即使没有命中记录也保留，避免清空/过滤后 TAB 消失导致上下文丢失
    if (captureTabMode === 'rules' && activeCaptureTab.startsWith('rule:') && !tabs.some((tab) => tab.key === activeCaptureTab)) {
      const rule = activeCaptureTab.slice(5);
      tabs.splice(0, 0, { key: activeCaptureTab, label: rule, title: rule, count: 0 });
    }
    for (const tab of tabs) {
      const button = el('button', tab.key === activeCaptureTab ? 'active' : undefined) as HTMLButtonElement;
      const label = el('span', 'capture-tab-label', tab.label);
      if (tab.title) button.title = tab.title;
      button.append(label);
      if (typeof tab.count === 'number') button.append(el('span', 'capture-tab-count', String(tab.count)));
      if (tab.imported) button.classList.add('imported');
      button.addEventListener('click', () => {
        if (activeCaptureTab === tab.key) return;
        selectCaptureTab(tab.key);
      });
      captureTabs.appendChild(button);
    }
    syncTabGroupToggle();
  }

  function applyTabSelection(key: string): void {
    activeCaptureTab = key;
    const next = parseCaptureTab(key);
    captureSource = next.source;
    capturePackage = next.package;
    selectedRule = next.rule;
    selectedUnmatched = next.unmatched;
    selectedId = undefined;
    currentDetail = undefined;
    detailTab = 'general';
    detailBodyExpanded = false;
  }

  function selectCaptureTab(key: string): void {
    clearCaptureSelection();
    applyTabSelection(key);
    syncClearButton();
    renderDetail();
    renderCaptureTabs();
    void refreshCaptures();
  }

  function syncClearButton(): void {
    const key = captureSource === 'imported' ? 'captures.clearImportedShortcut' : 'captures.clearShortcut';
    clearBtn.title = t(key);
    clearBtn.setAttribute('data-i18n-title', key);
  }

  async function importFiles(files: FileList | File[]): Promise<void> {
    if (!transport.importCaptures) {
      toast(t('captures.importUnsupported'), 'error');
      return;
    }
    if (importBusy) return;
    const list = Array.from(files);
    if (!list.length) return;
    importBusy = true;
    importBtn.disabled = true;
    let imported = 0;
    let skipped = 0;
    let lastPackage = '';
    const errors: string[] = [];
    try {
      for (const file of list) {
        try {
          const content = await file.text();
          const result = await transport.importCaptures(content, file.name);
          imported += Number(result.imported || 0);
          skipped += Number(result.skipped || 0);
          if (Array.isArray(result.importTabs)) importTabs = result.importTabs;
          if (Number(result.imported || 0) > 0) {
            lastPackage = result.package || result.source || file.name;
            if (lastPackage && !importTabs.some((tab) => tab.name === lastPackage)) {
              importTabs = [...importTabs, { name: lastPackage, count: Number(result.imported || 0) }];
            }
          }
        } catch (err) {
          errors.push(`${file.name}: ${(err as Error).message}`);
        }
      }
      if (imported > 0) {
        toast(t('captures.imported', {
          n: imported,
          skippedText: skipped > 0 ? t('captures.importSkipped', { n: skipped }) : ''
        }), 'ok');
        if (lastPackage) selectCaptureTab(`import:${lastPackage}`);
        else void refreshCaptures();
      } else if (errors.length) {
        toast(errors[0], 'error');
      } else if (skipped > 0) {
        toast(t('captures.importedNone'), 'error');
      }
    } finally {
      importBusy = false;
      importBtn.disabled = false;
      importFileInput.value = '';
    }
  }

  importBtn.addEventListener('click', () => importFileInput.click());
  importFileInput.addEventListener('change', () => void importFiles(importFileInput.files || []));
  capturesView.addEventListener('dragover', (event) => {
    if (!event.dataTransfer?.types?.includes('Files')) return;
    event.preventDefault();
  });
  capturesView.addEventListener('drop', (event) => {
    const files = event.dataTransfer?.files;
    if (!files?.length) return;
    event.preventDefault();
    void importFiles(files);
  });
  syncClearButton();
  renderCaptureTabs();

  // 结构化过滤条：每个字段都可用右侧 ¬ 按钮取反；空格分隔后交给统一的 q 解析器。
  const filterBar = el('div', 'capture-filters');
  const FILTER_BAR_STORAGE = 'jproxy.captureFiltersOpen';
  filterBar.style.display = storageGet(FILTER_BAR_STORAGE) === '1' ? 'flex' : 'none';
  const filterInputs: Record<string, HTMLInputElement> = {};
  const filterNegated = new Set<string>();
  function updateFilterBadge(): void {
    const active = Object.values(filterInputs).some((input) => input.value.trim().length > 0) || filterNegated.size > 0;
    filterToggleBtn.classList.toggle('active', active || filterBar.style.display === 'flex');
  }
  const filterSpecs: Array<[string, string, string]> = [
    ['host', 'host', 'captures.filterHost'],
    ['path', 'path', 'captures.filterPath'],
    ['status', 'status', 'captures.filterStatus'],
    ['mime', 'mime', 'captures.filterType'],
    ['duration', 'duration', 'captures.filterDuration']
  ];
  function composedCaptureQuery(): string {
    const tokens = Object.entries(filterInputs).map(([field, input]) => {
      const value = input.value.trim();
      return value ? `${filterNegated.has(field) ? '-' : ''}${field}:${value}` : '';
    });
    return composeCaptureQuery(searchInput.value, tokens);
  }
  for (const [field, token, labelKey] of filterSpecs) {
    const group = el('label', 'filter-field');
    const input = el('input', 'field') as HTMLInputElement;
    input.placeholder = t(labelKey);
    input.setAttribute('data-i18n-placeholder', labelKey);
    input.dataset.filterField = token;
    const negate = el('button', 'btn sm negate', '¬') as HTMLButtonElement;
    negate.type = 'button';
    negate.title = t('captures.negate');
    negate.setAttribute('data-i18n-title', 'captures.negate');
    negate.addEventListener('click', () => {
      if (filterNegated.has(field)) filterNegated.delete(field);
      else filterNegated.add(field);
      negate.classList.toggle('active', filterNegated.has(field));
      updateFilterBadge();
      clearCaptureSelection();
      void refreshCaptures();
    });
    input.addEventListener('input', () => {
      updateFilterBadge();
      clearCaptureSelection();
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => void refreshCaptures(), 200);
    });
    filterInputs[field] = input;
    const label = el('span', 'filter-label', t(labelKey));
    label.setAttribute('data-i18n', labelKey);
    group.append(label, input, negate);
    filterBar.appendChild(group);
  }
  const filterHint = el('span', 'sub', t('captures.filterHint'));
  filterHint.setAttribute('data-i18n', 'captures.filterHint');
  filterBar.appendChild(filterHint);
  capturesView.appendChild(filterBar);
  filterToggleBtn.addEventListener('click', () => {
    const open = filterBar.style.display !== 'flex';
    filterBar.style.display = open ? 'flex' : 'none';
    storageSet(FILTER_BAR_STORAGE, open ? '1' : '0');
    updateFilterBadge();
  });
  updateFilterBadge();

  function renderColumnsMenu(): void {
    columnsMenu.innerHTML = '';
    for (const key of CAPTURE_COLUMN_KEYS) {
      const label = el('label', 'column-option');
      const checkbox = document.createElement('input');
      checkbox.type = 'checkbox';
      checkbox.checked = captureColumns.includes(key);
      checkbox.addEventListener('change', () => {
        captureColumns = CAPTURE_COLUMN_KEYS.filter((candidate) =>
          candidate === key ? checkbox.checked : captureColumns.includes(candidate)
        );
        saveCaptureColumns(captureColumns);
        renderCaptureTable();
      });
      label.append(checkbox, document.createTextNode(t(`columns.${key}`)));
      columnsMenu.appendChild(label);
    }
    const reset = el('button', 'btn sm', t('columns.reset'));
    reset.setAttribute('data-i18n', 'columns.reset');
    reset.addEventListener('click', () => {
      captureColumns = DEFAULT_CAPTURE_COLUMNS.slice();
      saveCaptureColumns(captureColumns);
      storageSet(CAPTURE_COLUMN_WIDTHS_STORAGE, '');
      renderColumnsMenu();
      renderCaptureTable();
    });
    columnsMenu.appendChild(reset);
  }

  columnsBtn.addEventListener('click', () => {
    const visible = columnsMenu.style.display === 'block';
    if (visible) {
      columnsMenu.style.display = 'none';
      return;
    }
    exportMenu.style.display = 'none';
    renderColumnsMenu();
    const rect = columnsBtn.getBoundingClientRect();
    columnsMenu.style.left = `${Math.max(4, Math.min(rect.left, window.innerWidth - 200))}px`;
    columnsMenu.style.top = `${rect.bottom + 4}px`;
    columnsMenu.style.display = 'block';
  });

  /** 详情页「只看命中」：切换到对应规则 TAB */
  function applyRuleFilter(rule: string): void {
    const key = `rule:${rule}`;
    if (activeCaptureTab === key && captureSource === 'live') return;
    selectCaptureTab(key);
  }

  const capturesLayout = el('div', 'captures-layout');
  const captureList = el('div', 'capture-list');
  const tableWrap = el('div', 'capture-table');
  captureList.appendChild(tableWrap);
  const captureDetail = el('div', 'capture-detail');
  capturesLayout.append(captureList, captureDetail);
  capturesView.appendChild(capturesLayout);
  capturesSplitter = createSplitter(capturesLayout, captureDetail, 'jproxy.capturesSplit', 0.54, 'left');

  const selectionBar = el('div', 'selection-bar');
  const exportSelectedBtn = el('button', 'btn sm', t('captures.exportSelected')) as HTMLButtonElement;
  const clearSelectedBtn = el('button', 'btn sm', t('captures.clear')) as HTMLButtonElement;
  selectionBar.append(el('span', 'spacer'), exportSelectedBtn, clearSelectedBtn);
  selectionBar.style.display = 'none';
  capturesView.insertBefore(selectionBar, capturesLayout);

  // 仅在多选（>=2 条）时展示批量导出/清空按钮，单击行不再出现“已选中 N 条请求”提示
  function updateSelectionBar(): void {
    selectionBar.style.display = selectedRows.size > 1 ? 'flex' : 'none';
  }
  exportSelectedBtn.addEventListener('click', () => void downloadHar(Array.from(selectedRows)));
  clearSelectedBtn.addEventListener('click', () => {
    clearCaptureSelection();
    maybeRunPendingRefresh();
  });

  let draggingRows = false;
  let resizingColumn = false;
  let dragMoved = false;
  let dragModifiers = false;
  let dragAnchorId = '';
  let rowAnchorId = '';
  let dragStartX = 0;
  let dragStartY = 0;
  const selectedRows = new Set<string>();
  let menuOpen = false;
  let refreshPending = false;
  const syncPause = () => {
    pauseBtn.textContent = t(paused ? 'captures.resume' : 'captures.pause');
    pauseBtn.title = t(paused ? 'captures.pauseHintPaused' : 'captures.pauseHint');
    pauseBtn.classList.toggle('primary', paused);
  };
  pauseBtn.addEventListener('click', () => {
    const next = !paused;
    paused = next;
    writePausePreference(next);
    syncPause();
    void transport.setCapturePaused?.(next)?.catch((err) => {
      paused = !next;
      writePausePreference(paused);
      syncPause();
      toast((err as Error).message, 'error');
    });
  });
  const clearAllCaptures = async (): Promise<void> => {
    clearCaptureSelection();
    const clearing = captureSource;
    const pkg = capturePackage;
    await transport.clearCaptures(clearing, clearing === 'imported' ? pkg : undefined);
    selectedId = undefined;
    detailTab = 'general';
    detailBodyExpanded = false;
    if (clearing === 'imported') {
      // 当前导入包已清空，对应 TAB 消失，回到当前模式的默认实时 TAB
      applyTabSelection(defaultLiveTabKey());
      syncClearButton();
      renderCaptureTabs();
    } else if (captureTabMode === 'all' ? activeCaptureTab !== 'all' : activeCaptureTab !== 'unmatched') {
      applyTabSelection(captureTabMode === 'all' ? 'all' : 'unmatched');
      syncClearButton();
      renderCaptureTabs();
    }
    await refreshCaptures();
    renderDetail();
  };
  clearBtn.addEventListener('click', () => void clearAllCaptures());
  function downloadBlob(blob: Blob, filename: string): void {
    const url = URL.createObjectURL(blob);
    const anchor = el('a');
    anchor.href = url;
    anchor.download = filename;
    anchor.click();
    URL.revokeObjectURL(url);
  }

  function downloadText(filename: string, content: string, type: string): void {
    downloadBlob(new Blob([content], { type }), filename);
  }

  /** JSON/CSV/cURL 只用 UI 已加载的抓包，不依赖服务端导出接口。 */
  function exportSource(): CaptureSummary[] {
    return selectedRows.size
      ? captures.filter((item) => selectedRows.has(item.id))
      : filterCaptureItems(captures, composedCaptureQuery(), 500);
  }
  function stamp(extension: string): string {
    return `jproxy-${new Date().toISOString().replace(/[:.]/g, '-')}.${extension}`;
  }
  exportJsonBtn.addEventListener('click', () =>
    downloadText(stamp('json'), buildJsonExport(exportSource()), 'application/json;charset=utf-8'));
  exportCsvBtn.addEventListener('click', () =>
    downloadText(stamp('csv'), buildCsvExport(exportSource()), 'text/csv;charset=utf-8'));
  exportCurlBtn.addEventListener('click', () => {
    // 列表摘要不含请求头/请求体，按需分批拉取详情，保证导出的命令可重放
    void (async () => {
      const items = exportSource();
      try {
        const details: CaptureDetail[] = [];
        for (let offset = 0; offset < items.length; offset += 20) {
          const batch = items.slice(offset, offset + 20);
          details.push(...await Promise.all(batch.map((item) => transport.getCapture(item.id))));
        }
        downloadText(stamp('txt'), buildCurlExport(details), 'text/plain;charset=utf-8');
      } catch (err) {
        toast((err as Error).message, 'error');
      }
    })();
  });

  async function downloadHar(ids?: string[]): Promise<void> {
    try {
      const blob = await transport.exportHar(composedCaptureQuery(), selectedRule, ids, {
        source: captureSource,
        unmatched: selectedUnmatched,
        package: captureSource === 'imported' ? capturePackage : undefined
      });
      downloadBlob(blob, stamp('har'));
    } catch (err) {
      toast((err as Error).message, 'error');
    }
  }
  exportBtn.addEventListener('click', () => void downloadHar());
  exportToggleBtn.addEventListener('click', () => {
    if (exportMenu.style.display === 'block') {
      exportMenu.style.display = 'none';
      return;
    }
    columnsMenu.style.display = 'none';
    const rect = exportToggleBtn.getBoundingClientRect();
    exportMenu.style.left = `${Math.max(4, Math.min(rect.right - 160, window.innerWidth - 180))}px`;
    exportMenu.style.top = `${rect.bottom + 4}px`;
    exportMenu.style.display = 'block';
  });
  exportMenu.addEventListener('click', () => { exportMenu.style.display = 'none'; });

  async function sendSelectionToAi(ids: string[]): Promise<void> {
    if (!options.onSendToAi) return;
    try {
      const details = await Promise.all(ids.map((id) => transport.getCapture(id)));
      const blocks = details.map((detail, index) =>
        [
          `### [${index + 1}] ${detail.method} ${detail.url} → ${detail.statusCode || 'ERR'}`,
          `目标：${detail.upstreamUrl || detail.url}（IP ${detail.targetIp || '—'}，端口 ${detail.targetPort ?? '—'}）`,
          `客户端：${detail.remoteIp || '—'}:${detail.clientPort ?? '—'}${detail.upstreamProxy ? ` · 代理 ${detail.upstreamProxy}` : ''}`,
          `耗时：${detail.timing?.duration ?? 0} ms${detail.error ? `，错误：${detail.error}` : ''}`,
          `请求头：\n${formatHeaders(detail.reqHeaders)}`,
          `请求体：\n${clipText(detail.reqBody)}`,
          `响应头：\n${formatHeaders(detail.resHeaders)}`,
          `响应体：\n${clipText(detail.resBody)}`,
          `命中规则：${detail.matchedRules.map((rule) => rule.raw).join(' | ') || '无'}`
        ].join('\n')
      );
      const prompt = clipText(`请分析以下 jProxy 抓包请求：\n\n${blocks.join('\n\n---\n\n')}`, 30000);
      await options.onSendToAi(prompt);
      toast(t('captures.aiSent'), 'ok');
    } catch (err) {
      toast((err as Error).message, 'error');
    }
  }
  searchInput.addEventListener('input', () => {
    clearCaptureSelection();
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => void refreshCaptures(), 200);
  });

  function syncRowSelection(): void {
    for (const row of Array.from(tableWrap.querySelectorAll<HTMLTableRowElement>('tbody tr[data-capture-id]'))) {
      row.classList.toggle('row-selected', selectedRows.has(row.dataset.captureId!));
    }
    updateSelectionBar();
  }

  function clearCaptureSelection(): void {
    if (!selectedRows.size) return;
    selectedRows.clear();
    syncRowSelection();
  }

  function maybeRunPendingRefresh(): void {
    if (!refreshPending || draggingRows || resizingColumn || menuOpen || selectedRows.size) return;
    refreshPending = false;
    void refreshCaptures();
  }

  function rowRange(anchorId: string, endId: string): string[] {
    const rows = Array.from(tableWrap.querySelectorAll<HTMLTableRowElement>('tbody tr[data-capture-id]'));
    const start = rows.findIndex((row) => row.dataset.captureId === anchorId);
    const end = rows.findIndex((row) => row.dataset.captureId === endId);
    if (start < 0 || end < 0) return [];
    return rows.slice(Math.min(start, end), Math.max(start, end) + 1).map((row) => row.dataset.captureId!);
  }

  function openDetail(id: string): void {
    if (selectedId === id) return;
    selectedId = id;
    currentDetail = undefined;
    detailTab = 'general';
    detailBodyExpanded = false;
    renderCaptureTable();
    renderDetail();
    void loadDetail(id);
  }

  function rowAtPoint(x: number, y: number): HTMLTableRowElement | undefined {
    const node = document.elementFromPoint(x, y);
    return (node as HTMLElement | null)?.closest?.('tr[data-capture-id]') as HTMLTableRowElement | undefined;
  }

  const onCapturePointerDown = (event: PointerEvent): void => {
    if (event.button !== 0) return;
    const row = (event.target as HTMLElement | null)?.closest?.('tr[data-capture-id]') as HTMLTableRowElement | null;
    if (!row?.dataset.captureId) return;
    event.preventDefault();
    const id = row.dataset.captureId;
    dragAnchorId = id;
    dragStartX = event.clientX;
    dragStartY = event.clientY;
    dragMoved = false;
    dragModifiers = event.ctrlKey || event.metaKey || event.shiftKey;
    draggingRows = true;

    if (event.shiftKey && rowAnchorId) {
      selectedRows.clear();
      for (const rangeId of rowRange(rowAnchorId, id)) selectedRows.add(rangeId);
    } else if (event.ctrlKey || event.metaKey) {
      if (selectedRows.has(id)) selectedRows.delete(id);
      else selectedRows.add(id);
      rowAnchorId = id;
    } else {
      selectedRows.clear();
      selectedRows.add(id);
      rowAnchorId = id;
    }
    syncRowSelection();
    try {
      tableWrap.setPointerCapture(event.pointerId);
    } catch {
      /* 某些宿主不支持 pointer capture，document 上的 pointerup 仍会兜底 */
    }
  };

  const onCapturePointerMove = (event: PointerEvent): void => {
    if (!draggingRows) return;
    if (!dragMoved && Math.hypot(event.clientX - dragStartX, event.clientY - dragStartY) < 4) return;
    dragMoved = true;
    const row = rowAtPoint(event.clientX, event.clientY);
    if (!row?.dataset.captureId) return;
    if (event.ctrlKey || event.metaKey) {
      selectedRows.add(row.dataset.captureId);
    } else {
      selectedRows.clear();
      for (const id of rowRange(dragAnchorId, row.dataset.captureId)) selectedRows.add(id);
    }
    syncRowSelection();
  };

  const onCapturePointerUp = (): void => {
    if (!draggingRows) return;
    draggingRows = false;
    if (!dragMoved && !dragModifiers) {
      selectedRows.clear();
      syncRowSelection();
      openDetail(dragAnchorId);
    }
    maybeRunPendingRefresh();
  };

  const onCaptureSelectStart = (event: Event): void => event.preventDefault();
  const onCaptureMouseDown = (event: MouseEvent): void => {
    if (event.button === 0) event.preventDefault();
  };
  tableWrap.addEventListener('pointerdown', onCapturePointerDown);
  document.addEventListener('pointermove', onCapturePointerMove);
  document.addEventListener('pointerup', onCapturePointerUp);
  document.addEventListener('pointercancel', onCapturePointerUp);
  tableWrap.addEventListener('selectstart', onCaptureSelectStart);
  tableWrap.addEventListener('mousedown', onCaptureMouseDown);

  async function refreshCaptures(): Promise<void> {
    // 暂停只停止自动刷新（见下方轮询 / SSE 门控）；已有记录、筛选与导出仍须可用
    // 行选中/拖拽/右键菜单期间不重建表格，避免选中状态被刷新冲掉
    if (draggingRows || resizingColumn || menuOpen || selectedRows.size) {
      refreshPending = true;
      return;
    }
    try {
      const data = await transport.getCaptures(
        composedCaptureQuery(),
        selectedRule,
        captureSource,
        selectedUnmatched,
        captureSource === 'imported' ? capturePackage : undefined
      );
      captures = data.items;
      if (Array.isArray(data.importTabs)) {
        importTabs = data.importTabs;
      } else if (captureSource === 'imported' && capturePackage) {
        // 兼容未返回 importTabs 的宿主
        importTabs = captures.length
          ? [{ name: capturePackage, count: captures.length }]
          : importTabs.filter((tab) => tab.name !== capturePackage);
      }
      // 当前导入包已被清空/删除时，TAB 消失并回到当前模式的默认实时 TAB
      if (
        captureSource === 'imported' &&
        capturePackage &&
        Array.isArray(data.importTabs) &&
        !data.importTabs.some((tab) => tab.name === capturePackage) &&
        !captures.length
      ) {
        applyTabSelection(defaultLiveTabKey());
        syncClearButton();
        renderCaptureTabs();
        renderCaptureTable();
        void refreshCaptures();
        return;
      }
      // 规则 TAB / 导入 TAB 计数：兼容旧宿主未返回 facets 的情况
      if (Array.isArray(data.ruleFacets)) {
        liveRuleFacets = data.ruleFacets;
        liveUnmatchedCount = Number(data.unmatched || 0);
        liveMatching = Number(data.liveMatching ?? captures.length);
        importedTotal = Number(data.importedTotal ?? importedTotal);
      } else {
        const rulesMap = new Map<string, number>();
        let unmatched = 0;
        for (const item of captures) {
          if (!item.matchedRules.length) {
            unmatched += 1;
            continue;
          }
          for (const rule of new Set(item.matchedRules)) rulesMap.set(rule, (rulesMap.get(rule) || 0) + 1);
        }
        liveRuleFacets = Array.from(rulesMap.entries()).map(([rule, count]) => ({ rule, count }));
        liveUnmatchedCount = unmatched;
        liveMatching = captures.length;
        if (captureSource === 'imported') importedTotal = data.total;
        else importedTotal = Number(data.importedTotal || importedTotal);
      }
      // 规则模式且当前仍停留在「全部」（如上次会话保存为按规则模式）时，切到默认规则/未命中 TAB
      if (captureTabMode === 'rules' && captureSource === 'live' && activeCaptureTab === 'all') {
        const target = defaultLiveTabKey();
        selectCaptureTab(target);
        return;
      }
      renderCaptureTabs();
      renderCaptureTable();
      capturePill.lastElementChild!.textContent = t('topbar.captures', { n: captureSource === 'imported' ? importedTotal : data.total });
    } catch {
      /* 控制台未连接时静默 */
    }
  }

  function startColumnResize(
    event: PointerEvent,
    key: CaptureColumnKey,
    cols: Map<CaptureColumnKey, HTMLTableColElement>,
    table: HTMLTableElement
  ): void {
    if (event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    const col = cols.get(key);
    if (!col) return;
    const resizer = event.currentTarget as HTMLElement;
    const startX = event.clientX;
    const startWidth = col.getBoundingClientRect().width;
    let lastWidth = startWidth;
    resizingColumn = true;
    resizer.classList.add('dragging');
    const guide = el('div', 'col-resize-guide');
    tableWrap.appendChild(guide);
    const updateGuide = (): void => {
      const wrapRect = tableWrap.getBoundingClientRect();
      const colRect = col.getBoundingClientRect();
      guide.style.left = `${Math.round(colRect.right - wrapRect.left + tableWrap.scrollLeft - 1)}px`;
      guide.style.top = `${tableWrap.scrollTop}px`;
      guide.style.height = `${tableWrap.clientHeight}px`;
    };
    updateGuide();
    tableWrap.addEventListener('scroll', updateGuide, { passive: true });
    const previousCursor = document.body.style.cursor;
    const previousSelect = document.body.style.userSelect;
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
    document.body.classList.add('jp-col-resizing');

    const onMove = (move: PointerEvent): void => {
      lastWidth = Math.max(
        CAPTURE_COLUMN_MIN_WIDTH,
        Math.min(CAPTURE_COLUMN_MAX_WIDTH, startWidth + move.clientX - startX)
      );
      col.style.width = `${Math.round(lastWidth)}px`;
      let total = 0;
      for (const item of cols.values()) total += item.getBoundingClientRect().width;
      table.style.width = `${Math.round(total)}px`;
      updateGuide();
    };
    let finished = false;
    const onUp = (): void => {
      if (finished) return;
      finished = true;
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      resizer.removeEventListener('lostpointercapture', onUp);
      tableWrap.removeEventListener('scroll', updateGuide);
      guide.remove();
      resizer.classList.remove('dragging');
      document.body.style.cursor = previousCursor;
      document.body.style.userSelect = previousSelect;
      document.body.classList.remove('jp-col-resizing');
      resizingColumn = false;
      // 冻结当前所有可见列的宽度，避免重绘时 flex 列把拖窄的列弹回原尺寸
      const widths: CaptureColumnWidths = { ...loadCaptureColumnWidths(), [key]: Math.round(lastWidth) };
      for (const [colKey, colEl] of cols) {
        widths[colKey] = colKey === key ? Math.round(lastWidth) : Math.round(colEl.getBoundingClientRect().width);
      }
      saveCaptureColumnWidths(widths);
      renderCaptureTable();
    };
    try {
      resizer.setPointerCapture(event.pointerId);
    } catch {
      /* 某些宿主不支持 pointer capture 时退回 window 监听 */
    }
    resizer.addEventListener('lostpointercapture', onUp);
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  }

  function renderCaptureTable(): void {
    // 以滚动位置附近的行做锚点，新增抓包插入到顶部时视口不会跳动
    const wrapTop = tableWrap.getBoundingClientRect().top;
    const scrollTop = tableWrap.scrollTop;
    let anchorId = '';
    let anchorOffset = 0;
    for (const row of Array.from(tableWrap.querySelectorAll<HTMLTableRowElement>('tbody tr[data-capture-id]'))) {
      const rowTop = row.getBoundingClientRect().top - wrapTop;
      if (rowTop > scrollTop + 4) break;
      anchorId = row.dataset.captureId || '';
      anchorOffset = scrollTop - rowTop;
    }
    tableWrap.innerHTML = '';
    if (!captures.length) {
      const empty = el('div', 'empty');
      if (captureSource === 'imported') {
        empty.innerHTML = `<div><div class="big">⇩</div>${t('captures.emptyImportedTitle')}<br><small>${t('captures.emptyImportedHint')}</small></div>`;
      } else {
        empty.innerHTML = `<div><div class="big">⇄</div>${t('captures.emptyTitle')}<br><small>${t('captures.emptyHint')}</small></div>`;
      }
      tableWrap.appendChild(empty);
      return;
    }
    const table = el('table');
    table.style.tableLayout = 'fixed';
    const colgroup = document.createElement('colgroup');
    const cols = new Map<CaptureColumnKey, HTMLTableColElement>();
    const widths = resolveCaptureColumnWidths(captureColumns, tableWrap.clientWidth);
    let totalWidth = 0;
    for (const key of captureColumns) {
      const width = widths.get(key) || 110;
      const col = document.createElement('col');
      col.style.width = `${width}px`;
      cols.set(key, col);
      colgroup.appendChild(col);
      totalWidth += width;
    }
    table.style.width = `${Math.round(totalWidth)}px`;
    table.appendChild(colgroup);
    const thead = el('thead');
    const headRow = el('tr');
    for (const key of captureColumns) {
      const th = el('th', undefined, t(`columns.${key}`));
      const resizer = el('span', 'col-resizer');
      resizer.title = t('common.resizeColumn');
      resizer.setAttribute('data-i18n-title', 'common.resizeColumn');
      resizer.addEventListener('pointerdown', (event) => startColumnResize(event as PointerEvent, key, cols, table));
      th.appendChild(resizer);
      headRow.appendChild(th);
    }
    thead.appendChild(headRow);
    const tbody = el('tbody');
    for (const item of captures) {
      const row = el('tr');
      row.dataset.captureId = item.id;
      if (item.id === selectedId) row.classList.add('selected');
      if (selectedRows.has(item.id)) row.classList.add('row-selected');
      for (const key of captureColumns) row.appendChild(captureCell(key, item));
      tbody.appendChild(row);
    }
    table.append(thead, tbody);
    tableWrap.appendChild(table);
    const anchorRow = anchorId
      ? tableWrap.querySelector<HTMLTableRowElement>(`tbody tr[data-capture-id="${anchorId}"]`)
      : undefined;
    tableWrap.scrollTop = anchorRow
      ? Math.max(0, anchorRow.getBoundingClientRect().top - wrapTop + anchorOffset)
      : scrollTop;
  }

  // ───── 右键菜单：框选的请求行导出 / AI 分析 ─────
  const contextMenu = el('div', 'context-menu');
  contextMenu.style.display = 'none';
  root.appendChild(contextMenu);

  function closeContextMenu(): void {
    contextMenu.style.display = 'none';
    contextMenu.innerHTML = '';
    menuOpen = false;
    maybeRunPendingRefresh();
  }

  function selectedRowIds(target: EventTarget | null): string[] {
    if (selectedRows.size) return Array.from(selectedRows);
    const row = (target as HTMLElement | null)?.closest?.('tr[data-capture-id]') as HTMLTableRowElement | null;
    return row?.dataset.captureId ? [row.dataset.captureId] : [];
  }

  function renderContextMenu(x: number, y: number, ids: string[]): void {
    contextMenu.innerHTML = '';
    contextMenu.appendChild(el('div', 'menu-title', t('captures.selectedCount', { n: ids.length })));
    const exportItem = el('button', undefined, t('captures.exportSelected'));
    exportItem.addEventListener('click', () => {
      closeContextMenu();
      void downloadHar(ids);
    });
    contextMenu.appendChild(exportItem);
    if (options.onSendToAi) {
      const aiItem = el('button', undefined, t('captures.aiAnalyze'));
      aiItem.addEventListener('click', () => {
        closeContextMenu();
        void sendSelectionToAi(ids);
      });
      contextMenu.appendChild(aiItem);
    }
    contextMenu.style.left = `${Math.max(4, Math.min(x, window.innerWidth - 190))}px`;
    contextMenu.style.top = `${Math.max(4, Math.min(y, window.innerHeight - (options.onSendToAi ? 100 : 60)))}px`;
    contextMenu.style.display = 'block';
    menuOpen = true;
  }

  tableWrap.addEventListener('contextmenu', (event) => {
    const ids = selectedRowIds(event.target);
    if (!ids.length) return;
    event.preventDefault();
    renderContextMenu(event.clientX, event.clientY, ids);
  });
  const onDocMouseDown = (event: MouseEvent) => {
    if (menuOpen && !contextMenu.contains(event.target as Node)) closeContextMenu();
    if (
      columnsMenu.style.display === 'block' &&
      !columnsMenu.contains(event.target as Node) &&
      !columnsBtn.contains(event.target as Node)
    ) {
      columnsMenu.style.display = 'none';
    }
    if (
      exportMenu.style.display === 'block' &&
      !exportMenu.contains(event.target as Node) &&
      !exportToggleBtn.contains(event.target as Node)
    ) {
      exportMenu.style.display = 'none';
    }
  };
  const onDocKeyDown = (event: KeyboardEvent) => {
    if (event.key === 'Escape') {
      if (menuOpen) closeContextMenu();
      columnsMenu.style.display = 'none';
      exportMenu.style.display = 'none';
      if (selectedRows.size) {
        clearCaptureSelection();
        maybeRunPendingRefresh();
      }
      return;
    }
    if (event.key.toLowerCase() !== 'x' || !event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
    if (view !== 'captures') return;
    const target = event.target as HTMLElement | null;
    if (target?.closest?.('input, textarea, select, [contenteditable="true"]')) return;
    event.preventDefault();
    void clearAllCaptures();
  };
  document.addEventListener('mousedown', onDocMouseDown);
  document.addEventListener('keydown', onDocKeyDown);
  tableWrap.addEventListener('scroll', () => {
    if (menuOpen) closeContextMenu();
  });

  let detailTab: 'general' | 'preview' | 'request' | 'response' | 'rules' = 'general';
  let detailBodyMode: 'pretty' | 'raw' = 'pretty';
  let detailBodyExpanded = false;
  let currentDetail: CaptureDetail | undefined;

  const headerSectionOpen = new Map<string, boolean>();
  let connectSettingsOpen: boolean | undefined;

  function appendCodeBlock(
    parent: HTMLElement,
    text: string,
    language: CodeLanguage,
    highlight: boolean,
    preformatted = false
  ): void {
    const formatted = preformatted ? text : formatCode(text, language);
    // 末尾单个换行符不会产生额外行盒，行号需与之对齐
    const lineCount = formatted.replace(/\n$/, '').split('\n').length;
    const view = el('div', 'code-view');
    const gutter = el('pre', 'code-gutter');
    gutter.textContent = Array.from({ length: lineCount }, (_, index) => String(index + 1)).join('\n');
    const content = el('pre', 'mono code-content');
    content.innerHTML = highlight ? highlightCode(formatted, language) : escapeHtml(formatted);
    content.addEventListener('scroll', () => {
      gutter.scrollTop = content.scrollTop;
    });
    view.append(gutter, content);
    parent.appendChild(view);
  }

  function appendHeaderSection(parent: HTMLElement, title: string, headers: Record<string, string>): void {
    const section = el('details', 'detail-section');
    section.open = headerSectionOpen.get(title) ?? true;
    section.addEventListener('toggle', () => headerSectionOpen.set(title, section.open));
    section.appendChild(el('summary', undefined, title));
    const kv = el('div', 'kv');
    for (const [key, value] of Object.entries(headers)) {
      kv.append(el('span', 'k', key), el('span', 'v', value));
    }
    section.appendChild(kv);
    parent.appendChild(section);
  }

  async function loadCaInfo(): Promise<CaInfo | undefined> {
    if (caInfoCache) return caInfoCache;
    if (!transport.getCaInfo) return undefined;
    try {
      caInfoCache = await transport.getCaInfo();
      return caInfoCache;
    } catch (err) {
      toast((err as Error).message, 'error');
      return undefined;
    }
  }

  function appendConnectGuide(parent: HTMLElement, detail: CaptureDetail): void {
    const card = el('div', 'connect-guide');
    card.appendChild(el('div', 'connect-guide-title', t('detail.connectGuideTitle')));
    card.appendChild(el('p', 'connect-guide-desc', t('detail.connectHint')));
    const readyBox = el('div', 'connect-ready');
    card.appendChild(readyBox);

    const settings = el('details', 'connect-settings');
    settings.appendChild(el('summary', undefined, t('detail.caSettings')));
    const steps = el('div', 'connect-steps');
    settings.appendChild(steps);

    const step1 = el('div', 'connect-step');
    const head1 = el('div', 'connect-step-head');
    const mitmBadge = el('span', 'step-badge');
    head1.append(el('span', 'step-num', '1'), el('span', 'step-label', t('detail.stepMitm')), mitmBadge);
    step1.appendChild(head1);
    let enableBtn: HTMLButtonElement | undefined;
    if (transport.setMitm) {
      enableBtn = el('button', 'btn sm primary', t('detail.enableMitm'));
      enableBtn.addEventListener('click', () => {
        enableBtn!.disabled = true;
        void transport.setMitm!(true).then(async () => {
          await refreshStatus();
          toast(t('detail.mitmOn'), 'ok');
          renderDetail();
        }).catch((err) => toast((err as Error).message, 'error'))
          .finally(() => { enableBtn!.disabled = false; });
      });
      step1.appendChild(enableBtn);
    }
    steps.appendChild(step1);

    const step2 = el('div', 'connect-step');
    const head2 = el('div', 'connect-step-head');
    const caBadge = el('span', 'step-badge', '…');
    head2.append(el('span', 'step-num', '2'), el('span', 'step-label', t('detail.stepCa')), caBadge);
    step2.appendChild(head2);
    const actions = el('div', 'connect-actions');
    let installBtn: HTMLButtonElement | undefined;
    if (transport.installCa) {
      installBtn = el('button', 'btn sm primary', t('detail.installCa'));
      installBtn.addEventListener('click', () => {
        installBtn!.disabled = true;
        void transport.installCa!().then((result) => {
          const message = result?.message || t('detail.caResultOk');
          toast(message, result?.ok === false ? 'error' : 'ok');
          caInfoCache = undefined;
          void loadCaInfo().then(syncGuide);
          step2.querySelector('.connect-feedback')?.remove();
          step2.appendChild(el('div', `connect-feedback ${result?.ok === false ? 'warn' : 'ok'}`, message));
        }).catch((err) => toast((err as Error).message, 'error'))
          .finally(() => { installBtn!.disabled = false; });
      });
      actions.appendChild(installBtn);
    }
    if (transport.getCaInfo) {
      const downloadBtn = el('button', 'btn sm', t('detail.downloadCa'));
      downloadBtn.addEventListener('click', () => {
        void loadCaInfo().then((info) => {
          if (!info) return;
          const url = URL.createObjectURL(new Blob([info.cert], { type: 'application/x-pem-file' }));
          const link = el('a') as HTMLAnchorElement;
          link.href = url;
          link.download = 'jproxy-ca.cert.pem';
          link.click();
          setTimeout(() => URL.revokeObjectURL(url), 1000);
        });
      });
      const copyBtn = el('button', 'btn sm', t('detail.copyCommand'));
      copyBtn.addEventListener('click', () => {
        void loadCaInfo().then((info) => {
          if (!info) return;
          navigator.clipboard?.writeText(info.command);
          toast(t('common.copied'), 'ok');
        });
      });
      actions.append(downloadBtn, copyBtn);
      const code = el('pre', 'mono connect-command');
      step2.appendChild(el('div', 'sub', t('detail.caManualNote')));
      step2.appendChild(code);
      settings.addEventListener('toggle', () => {
        connectSettingsOpen = settings.open;
        if (!settings.open) return;
        void loadCaInfo().then((info) => {
          if (!info) return;
          code.textContent = info.command;
          code.title = info.path;
        });
      });
    }
    step2.appendChild(actions);
    steps.appendChild(step2);
    card.appendChild(settings);

    const retryHint = el('div', 'sub', t('detail.retryHint'));
    card.appendChild(retryHint);
    let host = '';
    try {
      host = new URL(detail.url).hostname;
    } catch {
      /* 忽略畸形 URL */
    }
    if (host) {
      const filterBtn = el('button', 'btn sm', t('detail.viewHostCaptures', { host }));
      filterBtn.addEventListener('click', () => {
        filterInputs.host.value = host;
        filterInputs.host.dispatchEvent(new Event('input', { bubbles: true }));
        filterBar.style.display = 'flex';
        storageSet(FILTER_BAR_STORAGE, '1');
        updateFilterBadge();
        clearCaptureSelection();
        selectedId = undefined;
        currentDetail = undefined;
        renderDetail();
        void refreshCaptures();
      });
      card.appendChild(filterBtn);
    }

    let synced = false;
    const syncGuide = (): void => {
      const trusted = caInfoCache?.trusted === true;
      const mitmOk = mitmEnabled === true;
      const ready = mitmOk && trusted;
      readyBox.className = `connect-ready ${ready ? 'ok' : 'warn'}`;
      readyBox.textContent = ready ? t('detail.decryptReady') : t('detail.decryptPending');
      if (!synced) {
        settings.open = connectSettingsOpen ?? !ready;
        synced = true;
      }
      mitmBadge.className = `step-badge ${mitmOk ? 'ok' : 'warn'}`;
      mitmBadge.textContent = mitmOk ? t('detail.enabled') : t('detail.disabled');
      caBadge.className = `step-badge ${trusted ? 'ok' : 'warn'}`;
      caBadge.textContent = trusted ? t('detail.caTrusted') : t('detail.caNotTrusted');
      if (enableBtn) enableBtn.style.display = mitmOk ? 'none' : '';
      if (installBtn) {
        installBtn.className = trusted ? 'btn sm' : 'btn sm primary';
        installBtn.textContent = trusted ? t('detail.reinstallCa') : t('detail.installCa');
      }
      retryHint.style.display = ready ? 'none' : '';
    };
    if (transport.getCaInfo) void loadCaInfo().then(syncGuide);
    else syncGuide();
    parent.appendChild(card);
  }

  function renderDetail(): void {
    captureDetail.innerHTML = '';
    // 未选中任何一行时完全隐藏右侧详情区与分隔线，列表占满整个宽度
    capturesLayout.classList.toggle('no-detail', !selectedId);
    if (!selectedId) return;
    capturesSplitter?.apply();
    const summary = captures.find((item) => item.id === selectedId);
    const headBox = el('div', 'detail-head');
    const line = el('div', 'line');
    line.append(
      el('span', `method ${summary?.method.toLowerCase() || ''}`, summary?.method || ''),
      el('span', `status ${statusClass(summary?.statusCode || 0)}`, summary ? String(summary.statusCode) : '')
    );
    const urlBox = el('div', 'url', summary?.url || '');
    headBox.append(line, urlBox);
    const tabs = el('div', 'detail-tabs');
    const tabDefs: Array<[typeof detailTab, string]> = [
      ['general', t('detail.tabGeneral')],
      ['preview', t('detail.tabPreview')],
      ['request', t('detail.tabRequest')],
      ['response', t('detail.tabResponse')],
      ['rules', t('detail.tabRules')]
    ];
    for (const [name, label] of tabDefs) {
      const button = el('button', name === detailTab ? 'active' : undefined, label);
      button.addEventListener('click', () => {
        detailTab = name;
        renderDetail();
      });
      tabs.appendChild(button);
    }
    const body = el('div', 'detail-body');
    captureDetail.append(headBox, tabs, body);

    if (!currentDetail || currentDetail.id !== selectedId) {
      body.appendChild(el('div', 'empty', t('detail.loading')));
      return;
    }
    const detail = currentDetail;
    if (detail.method === 'CONNECT') appendConnectGuide(body, detail);

    if (detailTab === 'general') {
      const kv = el('div', 'kv');
      const rows: Array<[string, string]> = [
        [t('detail.httpVersion'), detail.httpVersion],
        [t('detail.remoteIp'), detail.remoteIp || '—'],
        [t('columns.clientPort'), detail.clientPort ? String(detail.clientPort) : '—'],
        [t('columns.target'), detail.upstreamUrl || detail.url],
        [t('columns.targetIp'), detail.targetIp || '—'],
        [t('columns.targetPort'), detail.targetPort ? String(detail.targetPort) : '—'],
        [t('detail.dns'), `${detail.timing.dns ?? 0} ms`],
        [t('detail.connect'), `${detail.timing.connect ?? 0} ms`],
        [t('detail.firstByte'), `${detail.timing.firstByte ?? 0} ms`],
        [t('detail.duration'), `${detail.timing.duration ?? 0} ms`],
        [t('detail.reqSize'), formatSize(detail.reqBodySize)],
        [t('detail.resSize'), formatSize(detail.resBodySize)],
        [t('detail.statusMessage'), detail.statusMessage || '—']
      ];
      if (detail.error) rows.push([t('detail.error'), detail.error]);
      if (detail.imported) {
        rows.push([t('detail.importSource'), detail.importSource || '—']);
        if (detail.importFormat) rows.push([t('detail.importFormat'), detail.importFormat.toUpperCase()]);
        if (detail.importedAt) rows.push([t('detail.importedAt'), new Date(detail.importedAt).toLocaleString()]);
      }
      for (const [key, value] of rows) {
        kv.append(el('span', 'k', key), el('span', 'v', value));
      }
      body.appendChild(kv);
      appendHeaderSection(body, t('detail.responseHeaders'), detail.resHeaders);
      appendHeaderSection(body, t('detail.requestHeaders'), detail.reqHeaders);
      return;
    }

    if (detailTab === 'rules') {
      if (!detail.matchedRules.length) {
        body.appendChild(el('div', 'empty', t('detail.noRules')));
        return;
      }
      for (const rule of detail.matchedRules) {
        const row = el('div', 'rule-filter-row');
        const chip = el('span', 'rule-chip', rule.raw);
        chip.title = t('detail.lineTooltip', { line: rule.line });
        chip.addEventListener('click', () => {
          switchView('rules');
          editor?.goToLine(rule.line);
        });
        const onlyBtn = el('button', 'btn sm', t('captures.filterByRule')) as HTMLButtonElement;
        onlyBtn.title = t('captures.filterByRule');
        onlyBtn.addEventListener('click', () => applyRuleFilter(rule.raw));
        row.append(chip, onlyBtn);
        body.appendChild(row);
        if (rule.valueRefs.length) body.appendChild(el('div', 'sub', t('detail.valueRefs', { names: rule.valueRefs.join(', ') })));
      }
      return;
    }

    const mime = (detail.resHeaders['content-type'] || '').split(';')[0].trim().toLowerCase();
    if (detailTab === 'preview') {
      const toolbar = el('div', 'body-toolbar');
      const info = el('span', 'hint', `${mime || '—'} · ${formatSize(detail.resBodySize)}`);
      toolbar.append(info);
      if (detail.resTruncated) toolbar.append(el('span', 'hint warn', t('detail.truncated')));
      if (mime.startsWith('image/') && detail.resBase64) {
        const dataUrl = `data:${mime};base64,${detail.resBase64}`;
        const openLink = el('a', 'btn sm', t('detail.openImage')) as HTMLAnchorElement;
        openLink.href = dataUrl;
        openLink.target = '_blank';
        openLink.rel = 'noopener noreferrer';
        const name = detail.url.split('?')[0].split('/').pop() || 'capture';
        const downloadLink = el('a', 'btn sm', t('detail.download')) as HTMLAnchorElement;
        downloadLink.href = dataUrl;
        downloadLink.download = name;
        toolbar.append(el('span', 'spacer'), openLink, downloadLink);
        body.appendChild(toolbar);
        const wrap = el('div', 'preview-image-wrap');
        const img = el('img', 'preview-image') as HTMLImageElement;
        img.src = dataUrl;
        img.alt = detail.url;
        wrap.appendChild(img);
        body.appendChild(wrap);
        return;
      }
      if (detail.resBody) {
        const lang = detectLanguage(mime, detail.resBody);
        const formatted = formatCode(detail.resBody, lang);
        const copyBtn = el('button', 'btn sm', t('common.copy'));
        copyBtn.addEventListener('click', () => {
          navigator.clipboard?.writeText(formatted);
          toast(t('common.copied'));
        });
        toolbar.append(el('span', 'spacer'), copyBtn);
        body.appendChild(toolbar);
        appendCodeBlock(body, formatted, lang, true, true);
        return;
      }
      body.appendChild(toolbar);
      body.appendChild(el('div', 'empty', t('detail.previewEmpty')));
      return;
    }

    const isRequest = detailTab === 'request';
    const headers = isRequest ? detail.reqHeaders : detail.resHeaders;
    const raw = isRequest ? detail.reqBody : detail.resBody;
    const bodyBase64 = isRequest ? detail.reqBase64 : detail.resBase64;
    const bodyBinary = isRequest ? detail.reqBinary : detail.resBinary;
    const bodySize = isRequest ? detail.reqBodySize : detail.resBodySize;
    const bodyTruncated = isRequest ? detail.reqTruncated : detail.resTruncated;
    const bodyEncoding = isRequest ? detail.reqEncoding : detail.resEncoding;
    const bodyMime = (headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    appendHeaderSection(body, isRequest ? t('detail.requestHeaders') : t('detail.responseHeaders'), headers);

    // 默认只展示头部，内容需显式展开，避免大响应/二进制直接刷屏
    if (!detailBodyExpanded) {
      const toggle = el('button', 'btn sm primary', t('detail.showBody', { size: formatSize(bodySize) }));
      toggle.addEventListener('click', () => {
        detailBodyExpanded = true;
        renderDetail();
      });
      const expand = el('div', 'body-expand');
      expand.appendChild(toggle);
      body.appendChild(expand);
      return;
    }
    if (bodyBinary) {
      body.appendChild(el('div', 'sub', t('detail.binaryHint', { size: formatSize(bodySize) })));
      if (bodyMime.startsWith('image/') && bodyBase64) {
        const dataUrl = `data:${bodyMime};base64,${bodyBase64}`;
        const wrap = el('div', 'preview-image-wrap');
        const img = el('img', 'preview-image') as HTMLImageElement;
        img.src = dataUrl;
        img.alt = detail.url;
        wrap.appendChild(img);
        body.appendChild(wrap);
      }
      if (bodyTruncated) body.appendChild(el('div', 'hint warn', t('detail.truncated')));
      return;
    }

    const toolbar = el('div', 'body-toolbar');
    const copyBtn = el('button', 'btn sm', t('common.copy'));
    const prettyBtn = el('button', `btn sm${detailBodyMode === 'pretty' ? ' primary' : ''}`, t('detail.pretty'));
    const rawBtn = el('button', `btn sm${detailBodyMode === 'raw' ? ' primary' : ''}`, t('detail.raw'));
    const hint = el('span', 'hint', `${bodyMime || '—'} · ${t('common.chars', { n: formatSize(raw.length) })}${bodyEncoding ? ` · ${bodyEncoding}` : ''}`);
    toolbar.append(prettyBtn, rawBtn, copyBtn, el('span', 'spacer'), hint);
    if (bodyTruncated) toolbar.append(el('span', 'hint warn', t('detail.truncated')));
    prettyBtn.addEventListener('click', () => {
      detailBodyMode = 'pretty';
      renderDetail();
    });
    rawBtn.addEventListener('click', () => {
      detailBodyMode = 'raw';
      renderDetail();
    });
    copyBtn.addEventListener('click', () => {
      navigator.clipboard?.writeText(raw);
      toast(t('common.copied'));
    });
    body.appendChild(toolbar);
    if (!raw) {
      body.appendChild(el('div', 'empty', t('common.none')));
      return;
    }
    if (detailBodyMode === 'pretty') {
      appendCodeBlock(body, raw, detectLanguage(bodyMime, raw), true);
    } else {
      appendCodeBlock(body, raw, 'text', false);
    }
  }

  async function loadDetail(id: string): Promise<void> {
    try {
      const detail = await transport.getCapture(id);
      if (selectedId === id) {
        currentDetail = detail;
        renderDetail();
      }
    } catch (err) {
      toast((err as Error).message, 'error');
    }
  }

  async function selectCapture(id: string): Promise<void> {
    selectedId = id;
    currentDetail = undefined;
    detailTab = 'general';
    detailBodyExpanded = false;
    renderDetail();
    renderCaptureTable();
    await refreshCaptures();
    renderDetail();
    renderCaptureTable();
    void loadDetail(id);
  }

  const onNavigate = (event: Event): void => {
    const detail = (event as CustomEvent<{ view: ViewName; captureId?: string }>).detail;
    if (!detail || !views.has(detail.view)) return;
    switchView(detail.view);
    if (detail.captureId) void selectCapture(detail.captureId);
  };
  window.addEventListener('jproxy:navigate', onNavigate);

  const onRules = (): void => {
    void loadRules().then(() => toast(t('rules.reloaded')));
  };
  window.addEventListener('jproxy:rules', onRules);
  const onStatusPush = (): void => void refreshStatus();
  const onCapturesPush = (): void => {
    if (captureSource === 'imported' || !paused) void refreshCaptures();
  };
  window.addEventListener('jproxy:status', onStatusPush);
  window.addEventListener('jproxy:captures', onCapturesPush);

  // ───── 插件 ─────
  const pluginsView = views.get('plugins')!;
  const reloadPluginsBtn = el('button', 'btn sm', t('plugins.reload')) as HTMLButtonElement;
  reloadPluginsBtn.setAttribute('data-i18n', 'plugins.reload');
  if (!transport.reloadPlugins) reloadPluginsBtn.disabled = true;
  pluginsView.appendChild(head('plugins.title', 'plugins.subtitle', reloadPluginsBtn));
  const pluginCards = el('div', 'cards');
  pluginCards.style.overflow = 'auto';
  pluginsView.appendChild(pluginCards);

  const PLUGIN_COMMANDS = [
    'jproxy plugin init my-plugin',
    'jproxy plugin add ./my-plugin.cjs   # npm 包可加 --install',
    'jproxy plugin list | doctor | reload'
  ].join('\n');
  const PLUGIN_EXAMPLE = [
    'module.exports = {',
    "  name: 'my-plugin',",
    "  version: '1.0.0',",
    "  ui: { title: 'My plugin' },",
    '  operators: [{',
    "    name: 'x-my-header',",
    "    onResponse(value, api) { api.ctx.resHeaders['x-my-plugin'] = api.resolve(value); }",
    '  }],',
    "  scripts: { 'my-hook': (_name, ctx) => { ctx.meta.myHook = true; } }",
    '};'
  ].join('\n');

  const codeBlock = (text: string): HTMLElement => {
    const wrap = el('div', 'code-view');
    wrap.appendChild(el('pre', 'code-content', text));
    return wrap;
  };

  async function refreshPlugins(): Promise<void> {
    const [plugins, ops, status] = await Promise.all([
      transport.getPlugins(),
      transport.getOperators(),
      transport.getPluginStatus ? transport.getPluginStatus() : Promise.resolve(undefined)
    ]);
    operators = ops.builtin;
    pluginCards.innerHTML = '';

    const guide = el('div', 'card');
    guide.append(el('h3', undefined, t('plugins.guideTitle')), el('p', 'sub', t('plugins.guideDesc')));
    if (status) {
      const meta = el('div', 'tags');
      meta.appendChild(el('span', 'tag', `${t('plugins.guideDir')}: ${status.dir}`));
      meta.appendChild(
        el('span', 'tag', status.auto ? t('plugins.guideModeAuto') : `${t('plugins.guideModeConfigured')}: ${status.configured.join(', ') || '—'}`)
      );
      guide.appendChild(meta);
    }
    guide.appendChild(el('p', 'sub', t('plugins.guideCommands')));
    guide.appendChild(codeBlock(PLUGIN_COMMANDS));
    guide.appendChild(el('p', 'sub', t('plugins.guideExample')));
    guide.appendChild(codeBlock(PLUGIN_EXAMPLE));
    pluginCards.appendChild(guide);

    if (status?.errors.length) {
      const errorsCard = el('div', 'card');
      errorsCard.appendChild(el('h3', undefined, t('plugins.errorsTitle')));
      for (const error of status.errors) {
        errorsCard.appendChild(el('p', 'sub', `${error.source}: ${error.message}`));
      }
      pluginCards.appendChild(errorsCard);
    }

    if (!plugins.length && !ops.custom.length) {
      const card = el('div', 'card');
      card.append(el('h3', undefined, t('plugins.emptyTitle')), el('p', undefined, t('plugins.emptyHint')));
      pluginCards.appendChild(card);
    }

    // viewType 决定插件面板归属：只渲染元数据（标题/版本/操作符与脚本名）。
    // 第三方脚本资源与 CSP 加载暂不支持，这里绝不注入 <script> 或加载外部资产。
    const panels = new Map<string, HTMLElement>();
    for (const plugin of plugins) {
      const card = el('div', 'card');
      const title = plugin.ui?.title || plugin.ui?.label || plugin.name;
      card.append(el('h3', undefined, title), el('div', 'ver', plugin.version || ''));
      if (title !== plugin.name) card.appendChild(el('p', 'sub', plugin.name));
      if (plugin.description) card.appendChild(el('p', undefined, plugin.description));
      if (plugin.source) card.appendChild(el('p', 'sub', `${t('plugins.source')}: ${plugin.source}`));
      const tags = el('div', 'tags');
      const opNames = plugin.operators.length
        ? plugin.operators.map((name) => `${name}://`)
        : [t('plugins.noOperators')];
      const scriptNames = plugin.scripts.length
        ? plugin.scripts.map((name) => `script://${name}`)
        : [t('plugins.noScripts')];
      for (const name of [...opNames, ...scriptNames]) tags.appendChild(el('span', 'tag', name));
      card.appendChild(tags);
      const viewType = plugin.ui?.viewType?.trim();
      if (viewType) {
        let panel = panels.get(viewType);
        if (!panel) {
          panel = el('div', 'plugin-panel');
          panel.append(
            el('h3', undefined, `${t('plugins.viewType')}: ${viewType}`),
            el('p', 'sub', t('plugins.assetsNote'))
          );
          panels.set(viewType, panel);
        }
        panel.appendChild(card);
      } else {
        pluginCards.appendChild(card);
      }
    }
    for (const panel of panels.values()) pluginCards.appendChild(panel);
    if (ops.custom.length) {
      const card = el('div', 'card');
      card.append(el('h3', undefined, t('plugins.custom')));
      const tags = el('div', 'tags');
      for (const name of ops.custom) tags.appendChild(el('span', 'tag', `${name}://`));
      card.appendChild(tags);
      pluginCards.appendChild(card);
    }
  }

  reloadPluginsBtn.addEventListener('click', () => {
    if (!transport.reloadPlugins) return;
    reloadPluginsBtn.disabled = true;
    void transport.reloadPlugins()
      .then(() => refreshPlugins())
      .then(() => toast(t('plugins.reloaded')))
      .catch((err: unknown) => toast(String(err instanceof Error ? err.message : err)))
      .finally(() => { reloadPluginsBtn.disabled = false; });
  });

  // ───── 文档（完整规则速查，独立控制台与 VSCode 共用） ─────
  const docsView = views.get('docs')!;
  const docsHead = head('docs.title', 'docs.subtitle');
  const docsBody = el('div', 'view-body docs-body');
  docsView.append(docsHead, docsBody);

  function renderDocs(): void {
    docsBody.innerHTML = '';
    const wrap = el('div', 'docs-content');

    const section = (titleKey: string, hintKey?: string): HTMLElement => {
      const block = el('section', 'docs-section');
      block.appendChild(el('h2', undefined, t(titleKey)));
      if (hintKey) block.appendChild(el('p', 'sub', t(hintKey)));
      wrap.appendChild(block);
      return block;
    };

    const quick = section('docs.quickStart', 'docs.quickIntro');
    quick.appendChild(el('pre', 'mono', 'example.com  host://internal.example.com  resHeaders://{"x-from":"jproxy"}'));

    const patterns = section('docs.patternsTitle', 'docs.priority');
    const patternRows: Array<[string, string, string]> = [
      ['example.com', 'exact', 'docs.patterns.exact'],
      ['*.example.com', 'wildcard', 'docs.patterns.wildcard'],
      ['/\\/api\\/v\\d+/', 'regexp', 'docs.patterns.regexp'],
      ['/api/*', 'path', 'docs.patterns.path'],
      ['*', 'all', 'docs.patterns.all']
    ];
    const ptable = el('div', 'docs-table');
    for (const [pattern, type, desc] of patternRows) {
      const row = el('div', 'docs-row');
      row.append(el('code', undefined, pattern), el('span', 'docs-kind', type), el('span', 'docs-desc', t(desc)));
      ptable.appendChild(row);
    }
    patterns.appendChild(ptable);

    const syntax = section('docs.syntaxTitle');
    const syntaxRows: Array<[string, string]> = [
      ['@groupName', 'docs.syntaxItems.group'],
      ['!example.com  statusCode://500', 'docs.syntaxItems.disabled'],
      ['```mockJson … ```', 'docs.syntaxItems.valueBlock'],
      ['resHeaders://{...}  delay://300', 'docs.syntaxItems.combine']
    ];
    const stable = el('div', 'docs-table');
    for (const [code, desc] of syntaxRows) {
      const row = el('div', 'docs-row');
      row.append(el('code', undefined, code), el('span', 'docs-desc', t(desc)));
      stable.appendChild(row);
    }
    syntax.appendChild(stable);

    const ops = section('docs.operatorsTitle', 'docs.clickCopy');
    const phaseGroups: Array<['request' | 'response' | 'both', string]> = [
      ['request', 'docs.opRequest'],
      ['response', 'docs.opResponse'],
      ['both', 'docs.opBoth']
    ];
    for (const [phase, labelKey] of phaseGroups) {
      const group = operators.filter((item) => item.phase === phase);
      if (!group.length) continue;
      ops.appendChild(el('h3', 'docs-group', t(labelKey)));
      const table = el('div', 'docs-table');
      for (const item of group) {
        const row = el('div', 'docs-row');
        const code = el('code', 'docs-op', item.name);
        const desc = el('span', 'docs-desc', opDescription(item));
        const syntaxText = el('span', 'docs-syntax', `${t('docs.syntax')}: ${opSyntax(item)}`);
        const example = el('code', 'docs-example', item.example);
        example.title = t('docs.clickCopy');
        example.addEventListener('click', () => {
          navigator.clipboard?.writeText(item.example);
          toast(t('rules.copied', { example: item.example }));
        });
        row.append(code, desc, syntaxText, example);
        table.appendChild(row);
      }
      ops.appendChild(table);
    }
    docsBody.appendChild(wrap);
  }
  renderDocs();

  // ───── 语言 / 主题切换：只更新文本，不重建编辑器 ─────
  const offLocale = subscribeLocale(() => {
    applyI18n(app);
    syncTools();
    syncPause();
    // 默认模板跟随界面语言切换显示；issues 文案同步本地化
    const displayed = displayRaw(editor?.getValue() ?? rulesRaw);
    if (displayed !== (editor?.getValue() ?? rulesRaw)) {
      rulesRaw = displayed;
      editor?.setValue(displayed);
    }
    issues = localizeIssues(issues);
    editor?.setIssues(issues);
    renderFoot();
    renderStatusHint();
    simpleEditor?.refresh();
    renderSide();
    renderCaptureTabs();
    syncClearButton();
    renderCaptureTable();
    updateSelectionBar();
    renderDetail();
    renderDocs();
    void refreshStatus();
    if (view === 'plugins') void refreshPlugins();
  });
  const offTheme = subscribeTheme(syncTools);
  const unwatchTheme = watchThemeChanges();
  const unwatchSystemTheme = watchSystemTheme();
  const unwatchSystemLocale = watchSystemLocale();

  // SSE 可用时按需拉取；不可用时保留原有 3s 轮询兜底。
  const offEvents = transport.subscribeEvents?.((event) => {
    if (event.disconnected) {
      liveEvents = false;
      return;
    }
    liveEvents = true;
    lastEventAt = Date.now();
    if (event.type === 'rules') {
      void loadRules();
      return;
    }
    const nextPaused = typeof event.paused === 'boolean' ? event.paused : event.capturesPaused;
    if (typeof nextPaused === 'boolean' && nextPaused !== paused) {
      paused = nextPaused;
      writePausePreference(paused);
      syncPause();
    }
    void refreshStatus();
    if (view === 'captures' && (captureSource === 'imported' || !paused)) void refreshCaptures();
  });

  // ───── 初始化 ─────
  void (async () => {
    // localStorage 中的暂停状态在刷新后恢复到服务端，避免界面与抓包开关不一致。
    if (paused) await transport.setCapturePaused?.(true).catch(() => undefined);
    await refreshStatus();
    try {
      operators = (await transport.getOperators()).builtin;
    } catch {
      operators = [];
    }
    editor = createRuleEditor(editorHost, {
      value: '',
      operators,
      onValidate: (raw) => transport.validateRules(raw, rulesValues).then((result) => localizeIssues(result.issues)),
      onIssues: applyIssues,
      onSave: () => void saveRules()
    });
    simpleEditor = createSimpleRuleEditor(simpleHost, {
      onChange: (next) => editor?.setValue(next)
    });
    await loadRules();
    setRuleMode('simple');
    renderDetail();
    switchView(view);
    pollTimer = setInterval(() => {
      // 推送静默超过 10s（如服务端重启）也退回轮询。
      if (liveEvents && Date.now() - lastEventAt < 10000) return;
      liveEvents = false;
      void refreshStatus();
      if (view === 'captures' && (captureSource === 'imported' || !paused)) void refreshCaptures();
    }, 3000);
  })();

  return {
    destroy() {
      clearInterval(pollTimer);
      clearTimeout(searchTimer);
      clearTimeout(toastTimer);
      clearTimeout(valuesValidateTimer);
      offEvents?.();
      offLocale();
      offTheme();
      unwatchTheme();
      unwatchSystemTheme();
      unwatchSystemLocale();
      window.removeEventListener('jproxy:navigate', onNavigate);
      window.removeEventListener('jproxy:rules', onRules);
      window.removeEventListener('jproxy:status', onStatusPush);
      window.removeEventListener('jproxy:captures', onCapturesPush);
      resizingColumn = false;
      tableWrap.removeEventListener('pointerdown', onCapturePointerDown);
      document.removeEventListener('pointermove', onCapturePointerMove);
      document.removeEventListener('pointerup', onCapturePointerUp);
      document.removeEventListener('pointercancel', onCapturePointerUp);
      tableWrap.removeEventListener('selectstart', onCaptureSelectStart);
      tableWrap.removeEventListener('mousedown', onCaptureMouseDown);
      document.removeEventListener('mousedown', onDocMouseDown);
      document.removeEventListener('keydown', onDocKeyDown);
      editor?.destroy();
      simpleEditor?.destroy();
      rulesSplitter?.destroy();
      capturesSplitter?.destroy();
      root.innerHTML = '';
    }
  };
}
