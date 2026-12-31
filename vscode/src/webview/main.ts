import { mountConsole } from '@jproxy/core/ui/console-app';
import { consoleStyles, editorStyles } from '@jproxy/core/ui/styles';
import { getLocale, subscribeLocale, t } from '@jproxy/core/ui/i18n';
import { setHostTheme } from '@jproxy/core/ui/theme';
import type { CaInfo, CaInstallResult, CaptureDetail, CaptureImportResult, CaptureSummary, ConsoleTransport, OperatorRef, PluginInfo, PluginStatus, RuleOption } from '@jproxy/core/ui/console-app';
import type { RuleValidation } from '@jproxy/core';
import type { HostMessage, HostRequest, WebviewMessage } from '../protocol';

declare function acquireVsCodeApi(): {
  postMessage(message: WebviewMessage): void;
};

const api = acquireVsCodeApi();

// ───── 复用控制台样式 ─────
// 字体始终沿用编码工具设置；auto 模式下把 --jp-* 颜色令牌映射到 --vscode-* 变量，
// 让面板跟随 VS Code / Cursor / Windsurf / Trae / CodeBuddy 等工具的当前主题（含实时切换）。
// 手动 light/dark 仍用 jproxy 自带令牌，因此 :root[data-theme-mode='auto'] 限定作用域。
// 注意：这些 style 必须在 consoleStyles 之后注入，否则会被 :root 里的默认值覆盖。
const style = document.createElement('style');
style.textContent = `${consoleStyles}${editorStyles}`;
document.head.appendChild(style);
const themeStyle = document.createElement('style');
themeStyle.textContent = `
:root{--jp-ui:var(--vscode-font-family);--jp-mono:var(--vscode-editor-font-family)}
:root[data-theme-mode='auto']{
  --jp-bg:var(--vscode-editor-background);
  --jp-panel:var(--vscode-sideBar-background,var(--vscode-editor-background));
  --jp-panel-2:var(--vscode-editorWidget-background,var(--vscode-sideBar-background,var(--vscode-editor-background)));
  --jp-border:var(--vscode-panel-border,var(--vscode-widget-border,var(--vscode-editor-background)));
  --jp-fg:var(--vscode-editor-foreground);
  --jp-muted:var(--vscode-descriptionForeground,var(--vscode-editorLineNumber-foreground,var(--vscode-editor-foreground)));
  --jp-accent:var(--vscode-focusBorder,var(--vscode-button-background,#3b82f6));
  --jp-accent-soft:var(--vscode-list-activeSelectionBackground,var(--vscode-list-inactiveSelectionBackground,rgba(59,130,246,.18)));
  --jp-success:var(--vscode-charts-green,#16a34a);
  --jp-warning:var(--vscode-charts-orange,#b45309);
  --jp-danger:var(--vscode-inputValidation-errorBorder,var(--vscode-errorForeground,#ef4444));
  --jp-info:var(--vscode-charts-blue,#60a5fa);
  --jp-editor-bg:var(--vscode-editor-background);
  --jp-gutter-bg:var(--vscode-editorGutter-background,var(--vscode-editor-background));
  --jp-caret:var(--vscode-editorCursor-foreground,var(--vscode-editor-foreground));
  --jp-selection:var(--vscode-editor-selectionBackground,rgba(59,130,246,.35));
  --jp-comment:var(--vscode-descriptionForeground,#6b7a90);
  --jp-group:var(--vscode-charts-purple,#9333ea);
  --jp-pattern:var(--vscode-charts-blue,#0284c7);
  --jp-wildcard:var(--vscode-charts-cyan,#0891b2);
  --jp-regex:var(--vscode-charts-orange,#d97706);
  --jp-operator:var(--vscode-charts-purple,#4f46e5);
  --jp-value:var(--vscode-editor-foreground);
  --jp-ref:var(--vscode-charts-orange,#b45309);
  --jp-value-block:var(--vscode-charts-purple,#9333ea);
  --jp-code-bg:var(--vscode-textCodeBlock-background,rgba(124,77,255,.12));
  --jp-code-border:var(--vscode-widget-border,rgba(124,77,255,.24));
  --jp-code-fg:var(--vscode-charts-purple,#a78bfa);
  --jp-method-get:var(--vscode-charts-green,#34d399);
  --jp-method-post:var(--vscode-charts-blue,#60a5fa);
  --jp-method-put:var(--vscode-charts-yellow,#fbbf24);
  --jp-method-delete:var(--vscode-charts-red,#f87171);
  --jp-method-connect:var(--vscode-charts-purple,#c084fc);
  --jp-tooltip-bg:var(--vscode-editorHoverWidget-background,var(--vscode-editorWidget-background,var(--vscode-editor-background)));
  --jp-tooltip-fg:var(--vscode-editorHoverWidget-foreground,var(--vscode-editor-foreground));
}
:root[data-theme-mode='auto'] .btn.primary{color:var(--vscode-button-foreground,#fff)}
:root[data-theme-mode='auto'] .hl-value-open{background:var(--vscode-textBlockQuote-background,rgba(124,77,255,.08))}
:root[data-theme-mode='auto'] .hl-value-body{background:var(--vscode-textBlockQuote-background,rgba(124,77,255,.05))}
`;
document.head.appendChild(themeStyle);

// 首屏由宿主写入 data-host-theme；auto 模式据此解析明暗（而非系统偏好）
const hostTheme = document.documentElement.getAttribute('data-host-theme');
if (hostTheme === 'light' || hostTheme === 'dark') setHostTheme(hostTheme);

// ───── 消息桥 transport ─────
let nextId = 1;
const pending = new Map<number, { resolve: (value: unknown) => void; reject: (err: Error) => void }>();

type StripId<T> = T extends { id: number } ? Omit<T, 'id'> : never;
type ArgsOf<M extends HostRequest['method']> = Extract<StripId<HostRequest>, { method: M }>;
type ResultOf<M extends HostRequest['method']> = M extends 'getStatus'
  ? Record<string, unknown>
    : M extends 'getRules'
      ? { raw: string; values: Record<string, string>; rules: RuleOption[]; validation: RuleValidation }
    : M extends 'saveRules'
      ? { ok: boolean; validation: RuleValidation }
      : M extends 'validateRules'
        ? RuleValidation
        : M extends 'testPattern'
          ? { matched: boolean }
          : M extends 'getOperators'
            ? { builtin: OperatorRef[]; custom: string[] }
            : M extends 'getPlugins'
              ? PluginInfo[]
              : M extends 'getPluginStatus'
                ? PluginStatus
                : M extends 'reloadPlugins'
                  ? PluginStatus & { plugins: PluginInfo[] }
                  : M extends 'getCaptures'
                ? {
                    total: number;
                    items: CaptureSummary[];
                    ruleFacets?: Array<{ rule: string; count: number }>;
                    unmatched?: number;
                    liveMatching?: number;
                    importedTotal?: number;
                    importedMatching?: number;
                    source?: 'live' | 'imported';
                    package?: string;
                    importTabs?: Array<{ name: string; count: number }>;
                  }
                : M extends 'importCaptures'
                  ? CaptureImportResult
                  : M extends 'getCapture'
                  ? CaptureDetail
                  : M extends 'exportHar'
                    ? string
                    : M extends 'installCa'
                      ? CaInstallResult
                      : M extends 'getCaInfo'
                        ? CaInfo
                        : M extends 'setMitm'
                          ? void
                          : M extends 'setSystemProxy'
                            ? void
                            : M extends 'setCapturePaused'
                              ? void
                              : unknown;

function call<M extends HostRequest['method']>(request: ArgsOf<M>): Promise<ResultOf<M>> {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve: (value) => resolve(value as ResultOf<M>), reject });
    api.postMessage({ ...request, id } as HostRequest);
  });
}

window.addEventListener('message', (event: MessageEvent<HostMessage>) => {
  const message = event.data;
  if (!message || typeof message !== 'object' || !('kind' in message)) return;
  if (message.kind === 'push') {
    if (message.type === 'navigate') {
      window.dispatchEvent(new CustomEvent('jproxy:navigate', {
        detail: { view: message.view, captureId: message.captureId }
      }));
    } else if (message.type === 'captures') {
      window.dispatchEvent(new CustomEvent('jproxy:captures'));
    } else if (message.type === 'rules') {
      window.dispatchEvent(new CustomEvent('jproxy:rules', {
        detail: { raw: message.raw, values: message.values, validation: message.validation }
      }));
    } else if (message.type === 'status') {
      window.dispatchEvent(new CustomEvent('jproxy:status', {
        detail: {
          running: message.running,
          port: message.port,
          h2Port: message.h2Port,
          owner: message.owner,
          shared: message.shared,
          capturesPaused: message.capturesPaused,
          mitm: message.mitm
        }
      }));
    } else if (message.type === 'theme') {
      setHostTheme(message.mode);
    }
    return;
  }
  const entry = pending.get(message.id);
  if (!entry) return;
  pending.delete(message.id);
  if (message.ok) entry.resolve(message.result);
  else {
    const error = new Error(message.error) as Error & { validation?: RuleValidation };
    error.validation = message.validation;
    entry.reject(error);
  }
});

const transport: ConsoleTransport = {
  getStatus: () => call({ method: 'getStatus' }),
  getRules: () => call({ method: 'getRules' }),
  saveRules: (raw, values) => call({ method: 'saveRules', raw, values }),
  validateRules: (raw, values) => call({ method: 'validateRules', raw, values }),
  testPattern: (pattern, url) => call({ method: 'testPattern', pattern, url }),
  getOperators: () => call({ method: 'getOperators' }),
  getPlugins: () => call({ method: 'getPlugins' }),
  getPluginStatus: () => call({ method: 'getPluginStatus' }),
  reloadPlugins: async () => {
    await call({ method: 'reloadPlugins' });
  },
  getCaptures: (query, rule, source, unmatched, pkg) =>
    call({ method: 'getCaptures', query, rule, source, unmatched, package: pkg }),
  importCaptures: (content, filename) => call({ method: 'importCaptures', content, filename }),
  getCapture: (id) => call({ method: 'getCapture', id2: id }),
  deleteCapture: async (id) => {
    await call({ method: 'deleteCapture', id2: id });
  },
  clearCaptures: async (source, pkg) => {
    await call({ method: 'clearCaptures', source, package: pkg });
  },
  exportHar: async (query, rule, ids, options) => {
    const text = await call({
      method: 'exportHar',
      query,
      rule,
      ids,
      source: options?.source,
      unmatched: options?.unmatched,
      package: options?.package
    });
    return new Blob([text], { type: 'application/json' });
  },
  setSystemProxy: async (address) => {
    await call({ method: 'setSystemProxy', address });
  },
  setCapturePaused: async (paused) => {
    await call({ method: 'setCapturePaused', paused });
  },
  getCaInfo: () => call({ method: 'getCaInfo' }),
  installCa: () => call({ method: 'installCa' }),
  setMitm: async (enabled) => {
    await call({ method: 'setMitm', enabled });
  }
};

const root = document.getElementById('root')!;
mountConsole(root, {
  transport,
  compact: true,
  onSendToAi: (text) => api.postMessage({ kind: 'aiChat', text })
});

// 界面语言变化时通知宿主，让状态栏与树视图同步切换文案
const notifyLocale = () => api.postMessage({ kind: 'locale', locale: getLocale() });
notifyLocale();
subscribeLocale(notifyLocale);

// 顶栏加"启动/停止"按钮（VSCode 内代理由扩展宿主管理）
const topbar = root.querySelector('.topbar');
if (topbar) {
  const toggle = document.createElement('button');
  toggle.className = 'btn primary';
  let running = false;
  const updateToggleLabel = () => {
    toggle.textContent = running ? t('topbar.stopProxy') : t('topbar.startProxy');
  };
  const applyStatus = (status: { running?: boolean; port?: number }): void => {
    running = typeof status.running === 'boolean' ? status.running : Number(status.port || 0) > 0;
    updateToggleLabel();
  };
  window.addEventListener('jproxy:status', (event) => {
    applyStatus((event as CustomEvent<{ running?: boolean; port?: number }>).detail);
  });
  const syncToggle = async () => {
    const status = await call({ method: 'getStatus' });
    applyStatus(status as { running?: boolean; port?: number });
  };
  updateToggleLabel();
  subscribeLocale(updateToggleLabel);
  toggle.addEventListener('click', () => {
    toggle.disabled = true;
    call({ method: 'getStatus' })
      .then((status) => {
        const active = status as { running?: boolean; port?: number };
        const isRunning = typeof active.running === 'boolean' ? active.running : Number(active.port || 0) > 0;
        return call({ method: isRunning ? 'stopProxy' : 'startProxy' });
      })
      .then(syncToggle)
      .catch(() => undefined)
      .finally(() => (toggle.disabled = false));
  });
  topbar.insertBefore(toggle, topbar.querySelector('.pill'));
  window.addEventListener('focus', () => void syncToggle());
  void syncToggle();
}

api.postMessage({ kind: 'ready' });
