import type { CaptureSummary, RuleValidation } from '@jproxy/core';
import type { RuleOption } from '@jproxy/core/ui/console-app';

/**
 * VSCode 面板通信协议（请求/响应 + 推送）。
 * Webview 端的 ConsoleTransport 把每个方法调用变成一条 request，宿主处理后回 response。
 */

export type HostRequest =
  | { id: number; method: 'getStatus' }
  | { id: number; method: 'getRules' }
  | { id: number; method: 'saveRules'; raw: string; values: Record<string, string> }
  | { id: number; method: 'validateRules'; raw: string; values?: Record<string, string> }
  | { id: number; method: 'testPattern'; pattern: string; url: string }
  | { id: number; method: 'getOperators' }
  | { id: number; method: 'getPlugins' }
  | { id: number; method: 'getPluginStatus' }
  | { id: number; method: 'reloadPlugins' }
  | { id: number; method: 'getCaptures'; query: string; rule?: string; source?: 'live' | 'imported'; unmatched?: boolean; package?: string }
  | { id: number; method: 'importCaptures'; content: string; filename?: string }
  | { id: number; method: 'getCapture'; id2: string }
  | { id: number; method: 'deleteCapture'; id2: string }
  | { id: number; method: 'clearCaptures'; source?: 'live' | 'imported'; package?: string }
  | { id: number; method: 'exportHar'; query: string; rule?: string; ids?: string[]; source?: 'live' | 'imported'; unmatched?: boolean; package?: string }
  | { id: number; method: 'startProxy' }
  | { id: number; method: 'stopProxy' }
  | { id: number; method: 'setSystemProxy'; address: string | null }
  | { id: number; method: 'setCapturePaused'; paused: boolean }
  | { id: number; method: 'installCa' }
  | { id: number; method: 'getCaInfo' }
  | { id: number; method: 'setMitm'; enabled: boolean };

/** Webview → 宿主：界面语言变化通知（宿主状态栏/树视图跟随） */
export type WebviewLocale = { kind: 'locale'; locale: 'zh-CN' | 'en-US' };

/** 宿主 → Webview：响应或推送。响应带 `kind: 'response'`，便于与推送区分 */
export type HostResponse =
  | { kind: 'response'; id: number; ok: true; result: unknown }
  | { kind: 'response'; id: number; ok: false; error: string; validation?: RuleValidation };

export type ConsoleView = 'overview' | 'rules' | 'captures' | 'plugins' | 'docs';

export interface NavigateRequest {
  view: ConsoleView;
  captureId?: string;
}

/** 宿主 → Webview 推送 */
export type HostPush =
  | { kind: 'push'; type: 'notice'; message: string }
  | { kind: 'push'; type: 'theme'; mode: 'light' | 'dark' }
  | { kind: 'push'; type: 'captures'; items: CaptureSummary[] }
  | {
      kind: 'push';
      type: 'rules';
      raw: string;
      values: Record<string, string>;
      validation: RuleValidation;
    }
  | ({ kind: 'push'; type: 'navigate' } & NavigateRequest)
  | ({ kind: 'push'; type: 'status' } & HostStatus);

/** Webview 初始化完成，宿主可安全推送导航状态 */
export type WebviewReady = { kind: 'ready' };
/** Webview 请求把选中的抓包内容送入内置 AI 对话 */
export type WebviewAiChat = { kind: 'aiChat'; text: string };

/** Webview → 宿主 */
export type WebviewMessage = HostRequest | WebviewLocale | WebviewReady | WebviewAiChat;

/** 宿主 → Webview */
export type HostMessage = HostResponse | HostPush;

/** 无参数方法名 */
export type SimpleMethod =
  | 'getStatus'
  | 'getRules'
  | 'getOperators'
  | 'getPlugins'
  | 'getPluginStatus'
  | 'reloadPlugins'
  | 'clearCaptures'
  | 'startProxy'
  | 'stopProxy';

export interface HostStatus {
  running: boolean;
  port: number;
  /** 独立 h2c 监听器的实际端口；0 = 未启用/不可用（共享实例仅按远端状态回填） */
  h2Port: number;
  managePort: number;
  /** 控制台与代理共用同一端口 */
  sharedPort?: boolean;
  rulesFile: string;
  rules: number;
  captures: number;
  capturesPaused?: boolean;
  /** 当前宿主能否设置系统代理；本地编辑器实例无宿主 API，仅复用 CLI 实例时可用 */
  systemProxySupported?: boolean;
  /** HTTPS MITM 是否开启 */
  mitm?: boolean;
  pid: number;
  owner?: 'cli' | 'vscode' | 'unknown';
  shared?: boolean;
  /** 归属应用/主机/工作区，区分多个代码工具实例 */
  app?: string;
  host?: string;
  workspace?: string;
}

export interface HostRulesPayload {
  raw: string;
  values: Record<string, string>;
  rules: RuleOption[];
  validation: RuleValidation;
}

export interface HostCapturesPayload {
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

export interface HostImportResult {
  ok?: boolean;
  imported: number;
  skipped?: number;
  format?: string;
  total?: number;
  stored?: number;
  source?: string;
  package?: string;
  importTabs?: Array<{ name: string; count: number }>;
}

export interface HostOperatorsPayload {
  builtin: Array<{ name: string; description: string; syntax: string; example: string; phase: string }>;
  custom: string[];
}

export type HostPluginsPayload = Array<{
  name: string;
  version?: string;
  description?: string;
  source?: string;
  operators: string[];
  scripts: string[];
  ui?: { label?: string; title?: string; viewType?: string };
}>;

declare global {
  function acquireVsCodeApi(): {
    postMessage(message: WebviewMessage): void;
    getState(): unknown;
    setState(state: unknown): void;
  };
}

export {};
