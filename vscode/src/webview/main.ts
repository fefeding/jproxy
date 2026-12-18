import { mountConsole } from '@jproxy/core/ui/console-app';
import { consoleStyles, editorStyles } from '@jproxy/core/ui/styles';
import { getLocale, subscribeLocale, t } from '@jproxy/core/ui/i18n';
import type { CaptureDetail, CaptureSummary, ConsoleTransport, OperatorRef, PluginInfo, RuleOption } from '@jproxy/core/ui/console-app';
import type { RuleValidation } from '@jproxy/core';
import type { HostMessage, HostRequest, WebviewMessage } from '../protocol';

declare function acquireVsCodeApi(): {
  postMessage(message: WebviewMessage): void;
};

const api = acquireVsCodeApi();

// ───── 复用控制台样式 ─────
// 颜色由 jproxy 的 --jp-* 令牌控制（默认深色，可切换）；这里只把字体映射到 VSCode 设置。
// 注意：本 style 必须在 consoleStyles 之后注入，否则会被 :root 里的默认字体覆盖。
const style = document.createElement('style');
style.textContent = `${consoleStyles}${editorStyles}`;
document.head.appendChild(style);
const themeStyle = document.createElement('style');
themeStyle.textContent = `:root{--jp-ui:var(--vscode-font-family);--jp-mono:var(--vscode-editor-font-family)}`;
document.head.appendChild(themeStyle);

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
              : M extends 'getCaptures'
                ? { total: number; items: CaptureSummary[] }
                : M extends 'getCapture'
                  ? CaptureDetail
                  : M extends 'exportHar'
                    ? string
                    : M extends 'installCa'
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
    } else if (message.type === 'rules') {
      window.dispatchEvent(new CustomEvent('jproxy:rules', {
        detail: { raw: message.raw, values: message.values, validation: message.validation }
      }));
    } else if (message.type === 'status') {
      window.dispatchEvent(new CustomEvent('jproxy:status', {
        detail: { running: message.running, port: message.port, owner: message.owner, shared: message.shared }
      }));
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
  getCaptures: (query, rule) => call({ method: 'getCaptures', query, rule }),
  getCapture: (id) => call({ method: 'getCapture', id2: id }),
  deleteCapture: async (id) => {
    await call({ method: 'deleteCapture', id2: id });
  },
  clearCaptures: async () => {
    await call({ method: 'clearCaptures' });
  },
  exportHar: async (query, rule, ids) => {
    const text = await call({ method: 'exportHar', query, rule, ids });
    return new Blob([text], { type: 'application/json' });
  },
  installCa: () => call({ method: 'installCa' })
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
