/**
 * 控制台应用（浏览器端）：概览 / 规则编辑 / 抓包 / 插件四个视图。
 * 与框架无关，通过 fetch 调用管理 API。VSCode webview 通过适配层复用同一套 UI。
 * @module ui/console-app
 */

import { createRuleEditor } from './rule-editor';
import { getLocale, t, toggleLocale, subscribeLocale, watchSystemLocale, hasExplicitLocale, LOCALE_LABELS } from './i18n';
import { getMode, getResolvedMode, toggleMode, subscribeTheme, watchThemeChanges, watchSystemTheme } from './theme';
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

export interface CaptureSummary {
  id: string;
  startedAt: number;
  method: string;
  url: string;
  host: string;
  path: string;
  isHttps: boolean;
  statusCode: number;
  error?: string;
  timing: { duration?: number };
  matchedRules: string[];
  reqBodySize: number;
  resBodySize: number;
  mimeType: string;
}

export interface CaptureDetail {
  id: string;
  method: string;
  url: string;
  httpVersion: string;
  statusCode: number;
  statusMessage?: string;
  remoteIp?: string;
  timing: { dns?: number; connect?: number; firstByte?: number; duration?: number };
  error?: string;
  reqHeaders: Record<string, string>;
  resHeaders: Record<string, string>;
  reqBody: string;
  resBody: string;
  reqBodySize: number;
  resBodySize: number;
  matchedRules: Array<{ id: string; line: number; raw: string; pattern: string; operators: string[]; valueRefs: string[] }>;
}

export interface PluginInfo {
  name: string;
  version?: string;
  operators: string[];
  scripts: string[];
  ui?: { label?: string; title?: string };
}

/** 传输层：控制台用 fetch，VSCode webview 用消息桥实现同一接口 */
export interface ConsoleTransport {
  getStatus(): Promise<Record<string, unknown>>;
  getRules(): Promise<{ raw: string; values: Record<string, string>; validation: RuleValidation }>;
  saveRules(raw: string, values: Record<string, string>): Promise<{ ok: boolean; message?: string; validation?: RuleValidation }>;
  validateRules(raw: string): Promise<RuleValidation>;
  testPattern(pattern: string, url: string): Promise<{ matched: boolean }>;
  getOperators(): Promise<{ builtin: OperatorRef[]; custom: string[] }>;
  getPlugins(): Promise<PluginInfo[]>;
  getCaptures(query: string): Promise<{ total: number; items: CaptureSummary[] }>;
  getCapture(id: string): Promise<CaptureDetail>;
  deleteCapture(id: string): Promise<void>;
  clearCaptures(): Promise<void>;
  exportHar(query: string): Promise<Blob>;
  setSystemProxy?(address: string | null): Promise<void>;
  installCa?(): Promise<void>;
}

export function createFetchTransport(): ConsoleTransport {
  async function json<T>(url: string, init?: RequestInit): Promise<T> {
    const response = await fetch(url, init);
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
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  return {
    getStatus: () => json('/api/status'),
    getRules: () => json('/api/rules'),
    saveRules: (raw, values) => json('/api/rules', jsonInit('PUT', { raw, values })),
    validateRules: (raw) => json('/api/rules/validate', jsonInit('POST', { raw })),
    testPattern: (pattern, url) => json('/api/rules/test', jsonInit('POST', { pattern, url })),
    getOperators: () => json('/api/operators'),
    getPlugins: () => json('/api/plugins'),
    getCaptures: (query) => json(`/api/captures?q=${encodeURIComponent(query)}`),
    getCapture: (id) => json(`/api/captures/${id}`),
    deleteCapture: async (id) => json(`/api/captures/${id}`, { method: 'DELETE' }),
    clearCaptures: async () => json('/api/captures', { method: 'DELETE' }),
    exportHar: async (query) => {
      const response = await fetch(`/api/export?q=${encodeURIComponent(query)}`);
      if (!response.ok) throw new Error(`export failed: ${response.status}`);
      return response.blob();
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

function escapeHtml(text: string): string {
  return text.replace(/[&<>"]/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[char] || char);
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}

function statusClass(code: number): string {
  return code >= 500 ? 's5' : code >= 400 ? 's4' : code >= 300 ? 's3' : code >= 200 ? 's2' : '';
}

function tryFormatJson(text: string): string | null {
  if (!text) return null;
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return null;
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
  let pollTimer: ReturnType<typeof setInterval> | undefined;
  let searchTimer: ReturnType<typeof setTimeout> | undefined;
  let toastTimer: ReturnType<typeof setTimeout> | undefined;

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
  caBtn.addEventListener('click', () => { if (transport.installCa) void transport.installCa(); });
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
    const label = mode === 'auto' ? t('common.system') : t(mode === 'dark' ? 'common.dark' : 'common.light');
    themeBtn.textContent = `${icon} ${label}`;
    themeBtn.title = mode === 'auto' ? t('common.followSystem') : t('common.theme');
  }
  syncTools();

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
    if (next === 'captures') void refreshCaptures();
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
    body.append(grid, howto);
    overview.appendChild(body);
    // 语言切换时只重绘这块静态文档，不触碰编辑器
    subscribeLocale(renderHowto);
  }

  async function refreshStatus(): Promise<void> {
    try {
      const status = await transport.getStatus();
      const port = Number(status.port || 0);
      proxyPill.classList.toggle('on', port > 0);
      proxyPill.lastElementChild!.textContent = port > 0 ? t('topbar.proxyOn', { port }) : t('topbar.proxyOff');
      const total = Number(status.captures || 0);
      capturePill.lastElementChild!.textContent = t('topbar.captures', { n: total });
      const grid = overview.querySelector('#overview-grid');
      if (grid) {
        grid.innerHTML = '';
        const stats: Array<[string, string, string]> = [
          [t('overview.stats.port'), port > 0 ? String(port) : '—', port > 0 ? 'ok' : ''],
          // 共享端口时控制台与代理同端口，不再重复展示
          ...(status.sharedPort ? [] : [[t('overview.stats.managePort'), String(status.managePort || '—'), ''] as [string, string, string]]),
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
  const editorHost = el('div');
  editorHost.style.cssText = 'flex:1;min-height:0;display:flex';
  const rulesStatus = el('div', 'rules-status');
  const statusText = el('span');
  const statusHint = el('span');
  function renderStatusHint(): void {
    statusHint.innerHTML = `${t('rules.autocomplete')}<kbd>Tab</kbd> ${t('rules.confirm')} · ${t('rules.saveHint')}<kbd>⌘S</kbd>`;
  }
  renderStatusHint();
  rulesStatus.append(statusText, el('span', 'spacer'), statusHint);
  rulesMain.append(editorHost, rulesStatus);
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

  let editor: ReturnType<typeof createRuleEditor> | undefined;
  let valuesArea: HTMLTextAreaElement | undefined;
  let sideTab: 'issues' | 'ops' | 'values' = 'issues';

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
        [t('rules.reqPhase'), ['host', 'realIp', 'proxy', 'method', 'urlParams', 'reqHeaders', 'reqBody', 'reqReplace', 'redirect', 'file', 'log', 'script']],
        [t('rules.resPhase'), ['resHeaders', 'resBody', 'resReplace', 'statusCode', 'cache', 'disableCache', 'delay']]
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
      }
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
    issues = localizeIssues(data.validation.issues);
    if (editor) {
      editor.setValue(rulesRaw);
      editor.setIssues(issues);
    }
    renderSide();
  }

  async function saveRules(): Promise<void> {
    const raw = editor?.getValue() ?? rulesRaw;
    const validation = await transport.validateRules(raw);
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

  saveBtn.addEventListener('click', () => void saveRules());
  reloadBtn.addEventListener('click', () => {
    void loadRules().then(() => toast(t('rules.reloaded')));
  });

  // ───── 抓包 ─────
  const capturesView = views.get('captures')!;
  const searchInput = el('input', 'field search') as HTMLInputElement;
  searchInput.placeholder = t('captures.searchPlaceholder');
  searchInput.setAttribute('data-i18n-placeholder', 'captures.searchPlaceholder');
  const clearBtn = el('button', 'btn danger', t('captures.clear')) as HTMLButtonElement;
  clearBtn.setAttribute('data-i18n', 'captures.clear');
  const exportBtn = el('button', 'btn', t('captures.export')) as HTMLButtonElement;
  exportBtn.setAttribute('data-i18n', 'captures.export');
  const pauseBtn = el('button', 'btn', t('captures.pause')) as HTMLButtonElement;
  capturesView.appendChild(head('captures.title', 'captures.subtitle', searchInput, pauseBtn, exportBtn, clearBtn));
  const capturesLayout = el('div', 'captures-layout');
  const captureList = el('div', 'capture-list');
  const tableWrap = el('div', 'capture-table');
  captureList.appendChild(tableWrap);
  const captureDetail = el('div', 'capture-detail');
  capturesLayout.append(captureList, captureDetail);
  capturesView.appendChild(capturesLayout);

  let paused = false;
  const syncPause = () => {
    pauseBtn.textContent = t(paused ? 'captures.resume' : 'captures.pause');
  };
  pauseBtn.addEventListener('click', () => {
    paused = !paused;
    syncPause();
  });
  clearBtn.addEventListener('click', async () => {
    await transport.clearCaptures();
    selectedId = undefined;
    await refreshCaptures();
    renderDetail();
  });
  exportBtn.addEventListener('click', async () => {
    try {
      const blob = await transport.exportHar(searchInput.value);
      const url = URL.createObjectURL(blob);
      const anchor = el('a');
      anchor.href = url;
      anchor.download = `jproxy-${Date.now()}.har`;
      anchor.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      toast((err as Error).message, 'error');
    }
  });
  searchInput.addEventListener('input', () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => void refreshCaptures(), 200);
  });

  async function refreshCaptures(): Promise<void> {
    if (paused) return;
    try {
      const data = await transport.getCaptures(searchInput.value);
      captures = data.items;
      renderCaptureTable();
      capturePill.lastElementChild!.textContent = t('topbar.captures', { n: data.total });
    } catch {
      /* 控制台未连接时静默 */
    }
  }

  function renderCaptureTable(): void {
    tableWrap.innerHTML = '';
    if (!captures.length) {
      const empty = el('div', 'empty');
      empty.innerHTML = `<div><div class="big">⇄</div>${t('captures.emptyTitle')}<br><small>${t('captures.emptyHint')}</small></div>`;
      tableWrap.appendChild(empty);
      return;
    }
    const table = el('table');
    const thead = el('thead');
    const headRow = el('tr');
    for (const title of ['thMethod', 'thStatus', 'thUrl', 'thType', 'thSize', 'thTime']) {
      headRow.appendChild(el('th', undefined, t(`captures.${title}`)));
    }
    thead.appendChild(headRow);
    const tbody = el('tbody');
    for (const item of captures) {
      const row = el('tr');
      if (item.id === selectedId) row.classList.add('selected');
      const methodCell = el('td');
      const method = el('span', `method ${item.method.toLowerCase()}`, item.method);
      methodCell.appendChild(method);
      const statusCell = el('td');
      statusCell.appendChild(el('span', `status ${statusClass(item.statusCode)}`, item.error ? 'ERR' : String(item.statusCode || '—')));
      const urlCell = el('td', 'url-cell');
      const slash = item.url.indexOf('/', item.url.indexOf('://') + 3);
      urlCell.innerHTML = `<span class="host">${escapeHtml(item.url.slice(0, slash))}</span>${escapeHtml(item.url.slice(slash))}`;
      const typeCell = el('td', 'size-cell', item.mimeType.split(';')[0].replace(/^application\/(json|javascript)$/, '$1').trim() || (item.isHttps ? 'https' : 'http'));
      const sizeCell = el('td', 'size-cell', formatSize(item.resBodySize));
      const timeCell = el('td', 'time-cell', `${item.timing?.duration ?? 0} ms`);
      row.append(methodCell, statusCell, urlCell, typeCell, sizeCell, timeCell);
      row.addEventListener('click', () => {
        if (selectedId === item.id) return;
        selectedId = item.id;
        currentDetail = undefined;
        detailTab = 'general';
        renderCaptureTable();
        renderDetail();
        void loadDetail(item.id);
      });
      tbody.appendChild(row);
    }
    table.append(thead, tbody);
    tableWrap.appendChild(table);
  }

  let detailTab: 'general' | 'request' | 'response' | 'rules' = 'general';
  let detailBodyMode: 'pretty' | 'raw' = 'pretty';
  let currentDetail: CaptureDetail | undefined;

  function renderDetail(): void {
    captureDetail.innerHTML = '';
    if (!selectedId) {
      const empty = el('div', 'empty');
      empty.innerHTML = `<div><div class="big">▣</div>${t('detail.empty')}</div>`;
      captureDetail.appendChild(empty);
      return;
    }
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

    if (detailTab === 'general') {
      const kv = el('div', 'kv');
      const rows: Array<[string, string]> = [
        [t('detail.httpVersion'), detail.httpVersion],
        [t('detail.remoteIp'), detail.remoteIp || '—'],
        [t('detail.dns'), `${detail.timing.dns ?? 0} ms`],
        [t('detail.connect'), `${detail.timing.connect ?? 0} ms`],
        [t('detail.firstByte'), `${detail.timing.firstByte ?? 0} ms`],
        [t('detail.duration'), `${detail.timing.duration ?? 0} ms`],
        [t('detail.reqSize'), formatSize(detail.reqBodySize)],
        [t('detail.resSize'), formatSize(detail.resBodySize)],
        [t('detail.statusMessage'), detail.statusMessage || '—']
      ];
      if (detail.error) rows.push([t('detail.error'), detail.error]);
      for (const [key, value] of rows) {
        kv.append(el('span', 'k', key), el('span', 'v', value));
      }
      body.appendChild(kv);
      return;
    }

    if (detailTab === 'rules') {
      if (!detail.matchedRules.length) {
        body.appendChild(el('div', 'empty', t('detail.noRules')));
        return;
      }
      for (const rule of detail.matchedRules) {
        const chip = el('span', 'rule-chip', rule.raw);
        chip.title = t('detail.lineTooltip', { line: rule.line });
        chip.addEventListener('click', () => {
          switchView('rules');
          editor?.goToLine(rule.line);
        });
        body.appendChild(chip);
        if (rule.valueRefs.length) body.appendChild(el('div', 'sub', t('detail.valueRefs', { names: rule.valueRefs.join(', ') })));
      }
      return;
    }

    const isRequest = detailTab === 'request';
    const headers = isRequest ? detail.reqHeaders : detail.resHeaders;
    const raw = isRequest ? detail.reqBody : detail.resBody;
    const toolbar = el('div', 'body-toolbar');
    const copyBtn = el('button', 'btn sm', t('common.copy'));
    const prettyBtn = el('button', `btn sm${detailBodyMode === 'pretty' ? ' primary' : ''}`, t('detail.pretty'));
    const rawBtn = el('button', `btn sm${detailBodyMode === 'raw' ? ' primary' : ''}`, t('detail.raw'));
    const hint = el('span', 'hint', t('common.chars', { n: formatSize(raw.length) }));
    toolbar.append(prettyBtn, rawBtn, copyBtn, hint);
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
    const kv = el('div', 'kv');
    for (const [key, value] of Object.entries(headers)) {
      kv.append(el('span', 'k', key), el('span', 'v', value));
    }
    body.appendChild(kv);
    body.appendChild(el('div', 'sub', ' '));
    const pretty = detailBodyMode === 'pretty' ? tryFormatJson(raw) : null;
    const pre = el('pre', 'mono');
    pre.textContent = pretty ?? (raw || t('common.none'));
    body.appendChild(pre);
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
    renderCaptureTable();
    renderDetail();
    await refreshCaptures();
    renderCaptureTable();
    renderDetail();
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

  // ───── 插件 ─────
  const pluginsView = views.get('plugins')!;
  pluginsView.appendChild(head('plugins.title', 'plugins.subtitle'));
  const pluginCards = el('div', 'cards');
  pluginCards.style.overflow = 'auto';
  pluginsView.appendChild(pluginCards);

  async function refreshPlugins(): Promise<void> {
    const [plugins, ops] = await Promise.all([transport.getPlugins(), transport.getOperators()]);
    operators = ops.builtin;
    pluginCards.innerHTML = '';
    if (!plugins.length) {
      const card = el('div', 'card');
      card.innerHTML = `<h3>${t('plugins.emptyTitle')}</h3><p>${t('plugins.emptyHint')}</p>`;
      pluginCards.appendChild(card);
    }
    for (const plugin of plugins) {
      const card = el('div', 'card');
      card.append(el('h3', undefined, plugin.name), el('div', 'ver', plugin.version || ''));
      if (plugin.ui?.title) card.appendChild(el('p', undefined, plugin.ui.title));
      const tags = el('div', 'tags');
      for (const name of plugin.operators) tags.appendChild(el('span', 'tag', `${name}://`));
      for (const name of plugin.scripts) tags.appendChild(el('span', 'tag', `script://${name}`));
      card.appendChild(tags);
      pluginCards.appendChild(card);
    }
    if (ops.custom.length) {
      const card = el('div', 'card');
      card.append(el('h3', undefined, t('plugins.custom')));
      const tags = el('div', 'tags');
      for (const name of ops.custom) tags.appendChild(el('span', 'tag', `${name}://`));
      card.appendChild(tags);
      pluginCards.appendChild(card);
    }
  }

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
    renderSide();
    renderCaptureTable();
    renderDetail();
    renderDocs();
    void refreshStatus();
    if (view === 'plugins') void refreshPlugins();
  });
  const offTheme = subscribeTheme(syncTools);
  const unwatchTheme = watchThemeChanges();
  const unwatchSystemTheme = watchSystemTheme();
  const unwatchSystemLocale = watchSystemLocale();

  // ───── 初始化 ─────
  void (async () => {
    await refreshStatus();
    try {
      operators = (await transport.getOperators()).builtin;
    } catch {
      operators = [];
    }
    editor = createRuleEditor(editorHost, {
      value: '',
      operators,
      onValidate: (raw) => transport.validateRules(raw).then((result) => localizeIssues(result.issues)),
      onIssues: (next) => {
        issues = next;
        const errors = next.filter((issue) => issue.severity === 'error').length;
        const warnings = next.length - errors;
        statusText.innerHTML = '';
        statusText.append(
          el('span', errors ? 'err' : 'ok', errors ? t('rules.nErrors', { n: errors }) : t('rules.valid')),
          errors || warnings ? el('span', warnings ? 'warn' : '', warnings ? t('rules.nWarnings', { n: warnings }) : '') : (el('span') as HTMLElement)
        );
        if (sideTab === 'issues') renderSide();
      },
      onSave: () => void saveRules()
    });
    await loadRules();
    renderDetail();
    switchView(view);
    pollTimer = setInterval(() => {
      void refreshStatus();
      if (view === 'captures') void refreshCaptures();
    }, 3000);
  })();

  return {
    destroy() {
      clearInterval(pollTimer);
      clearTimeout(searchTimer);
      clearTimeout(toastTimer);
      offLocale();
      offTheme();
      unwatchTheme();
      unwatchSystemTheme();
      unwatchSystemLocale();
      window.removeEventListener('jproxy:navigate', onNavigate);
      window.removeEventListener('jproxy:rules', onRules);
      editor?.destroy();
      root.innerHTML = '';
    }
  };
}
