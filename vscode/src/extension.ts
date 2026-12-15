import * as vscode from 'vscode';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {
  CaptureStore,
  CertificateManager,
  ForwardProxy,
  defaultCADir,
  ensureCA,
  defaultRulesComment,
  captureToSummary,
  getOperatorReference,
  getPlugins,
  toHar,
  validateRules,
  testPattern
} from '@jproxy/core';
import { getLocale, setLocale, t } from '@jproxy/core/ui/i18n';
import type { RequestContext } from '@jproxy/core';
import type { HostMessage, HostRequest, HostStatus, NavigateRequest, WebviewMessage } from './protocol';
import type { RuleValidation } from '@jproxy/core';

const VIEW_TYPE = 'jproxy.dashboard';
const captures = new CaptureStore();
let proxy: ForwardProxy | undefined;
let panel: vscode.WebviewPanel | undefined;
let treeProvider: CaptureTreeProvider | undefined;
let webviewReady = false;
let pendingNavigation: NavigateRequest | undefined;

// 宿主侧文案默认跟随 VSCode 显示语言；Webview 内切换语言后会同步覆盖这里。
setLocale((vscode.env.language || '').toLowerCase().startsWith('en') ? 'en-US' : 'zh-CN');

function getNonce(): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let text = '';
  for (let i = 0; i < 32; i++) text += alphabet[Math.floor(Math.random() * alphabet.length)];
  return text;
}

function rulesFile(): string {
  const configured = vscode.workspace.getConfiguration('jproxy').get<string>('rulesFile');
  if (configured) return configured;
  const folder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  return folder
    ? path.join(folder, '.jproxy', 'rules.txt')
    : path.join(os.homedir(), '.jproxy', 'rules.txt');
}

async function readRules(): Promise<string> {
  try {
    return await fsp.readFile(rulesFile(), 'utf8');
  } catch {
    return defaultRulesComment(getLocale());
  }
}

/** 当前生效的规则（代理未启动时读文件） */
async function currentRules(): Promise<{ raw: string; values: Record<string, string> }> {
  if (proxy) {
    const set = proxy.engine.getRuleSet();
    return { raw: set.raw, values: set.values };
  }
  return { raw: await readRules(), values: {} };
}

function extraOperators(): string[] {
  if (!proxy) return [];
  const builtin = new Set(getOperatorReference().map((ref) => ref.name));
  return proxy.engine.operatorNames().filter((name) => !builtin.has(name));
}

interface CaptureItem {
  kind: 'capture';
  ctx: RequestContext;
}

interface ActionItem {
  kind: 'action';
  id: string;
  label: string;
  icon: string;
  command: string;
  args?: NavigateRequest[];
  description?: string;
  tooltip?: string;
}

interface CapturesGroupItem {
  kind: 'captures';
}

type TreeNode = CaptureItem | ActionItem | CapturesGroupItem;

const CAPTURES_GROUP: CapturesGroupItem = { kind: 'captures' };

class CaptureTreeProvider implements vscode.TreeDataProvider<TreeNode> {
  private readonly emitter = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.emitter.event;

  refresh(): void {
    this.emitter.fire();
  }

  getTreeItem(element: TreeNode): vscode.TreeItem {
    if (element.kind === 'capture') {
      const item = new vscode.TreeItem(`${element.ctx.method} ${element.ctx.url}`, vscode.TreeItemCollapsibleState.None);
      item.description = String(element.ctx.statusCode);
      const matched = element.ctx.matchedRules.map((r) => r.raw).join(', ') || t('vscode.none');
      item.tooltip = `${element.ctx.method} ${element.ctx.url}\n${t('vscode.matchedRules', { rules: matched })}`;
      item.command = {
        command: 'jproxy.showDashboard',
        title: t('vscode.openPanel'),
        arguments: [{ view: 'captures', captureId: element.ctx.id }]
      };
      item.iconPath = new vscode.ThemeIcon('arrow-right');
      return item;
    }

    if (element.kind === 'captures') {
      const item = new vscode.TreeItem(
        t('vscode.capturesSection', { n: captures.size }),
        vscode.TreeItemCollapsibleState.Expanded
      );
      item.iconPath = new vscode.ThemeIcon('list-unordered');
      item.contextValue = 'jproxy.captures.group';
      item.command = {
        command: 'jproxy.showDashboard',
        title: t('vscode.openDashboard'),
        arguments: [{ view: 'captures' }]
      };
      return item;
    }

    const item = new vscode.TreeItem(element.label, vscode.TreeItemCollapsibleState.None);
    item.id = element.id;
    item.iconPath = new vscode.ThemeIcon(element.icon);
    item.description = element.description;
    item.tooltip = element.tooltip || element.label;
    item.command = { command: element.command, title: element.label, arguments: element.args };
    item.contextValue = `jproxy.action.${element.id}`;
    return item;
  }

  getChildren(element?: TreeNode): TreeNode[] {
    if (!element) {
      const running = !!proxy;
      const port = proxy?.listeningPort;
      const navItem = (id: string, label: string, view: NavigateRequest['view'], icon: string): ActionItem => ({
        kind: 'action',
        id: `view-${id}`,
        label,
        icon,
        command: 'jproxy.showDashboard',
        args: [{ view }],
        tooltip: label
      });
      return [
        {
          kind: 'action',
          id: 'status',
          label: running ? t('vscode.statusRunningLabel', { port: port ?? 0 }) : t('vscode.statusStoppedLabel'),
          icon: running ? 'radio-tower' : 'circle-slash',
          command: 'jproxy.showDashboard',
          args: [{ view: 'overview' }],
          tooltip: running ? t('vscode.runningTooltip') : t('vscode.stoppedTooltip')
        },
        navItem('overview', t('nav.overview'), 'overview', 'dashboard'),
        navItem('rules', t('nav.rules'), 'rules', 'edit'),
        CAPTURES_GROUP,
        navItem('plugins', t('nav.plugins'), 'plugins', 'extensions'),
        navItem('docs', t('nav.docs'), 'docs', 'book')
      ];
    }

    if (element.kind === 'captures') {
      const items: TreeNode[] = captures.list(80).map((ctx) => ({ kind: 'capture', ctx }));
      if (items.length) return items;
      return [{
        kind: 'action',
        id: 'no-captures',
        label: t('vscode.noCaptures'),
        icon: 'info',
        command: 'jproxy.showDashboard',
        args: [{ view: 'captures' }],
        description: t('vscode.noCapturesHint'),
        tooltip: t('vscode.noCapturesHint')
      }];
    }

    return [];
  }
}

function post(message: HostMessage): void {
  void panel?.webview.postMessage(message);
}

function postCaptures(): void {
  post({ kind: 'push', type: 'captures', items: captures.list(200).map(captureToSummary) });
}

function postStatus(): void {
  post({ kind: 'push', type: 'status', ...statusPayload() });
}

function postNavigate(request: NavigateRequest): void {
  pendingNavigation = request;
  if (webviewReady) {
    post({ kind: 'push', type: 'navigate', ...request });
    pendingNavigation = undefined;
  }
}

function flushNavigation(): void {
  if (!webviewReady || !pendingNavigation) return;
  post({ kind: 'push', type: 'navigate', ...pendingNavigation });
  pendingNavigation = undefined;
}

function statusPayload(): HostStatus {
  return {
    running: !!proxy,
    port: proxy?.listeningPort || 0,
    managePort: 0,
    rulesFile: rulesFile(),
    rules: proxy ? proxy.engine.getRuleSet().rules.length : 0,
    captures: captures.size,
    pid: process.pid
  };
}

function syncStatusBar(bar: vscode.StatusBarItem): void {
  bar.text = proxy ? t('vscode.statusRunning', { port: proxy.listeningPort }) : t('vscode.statusStopped');
  bar.tooltip = proxy ? t('vscode.runningTooltip') : t('vscode.stoppedTooltip');
}

async function startProxy(bar?: vscode.StatusBarItem): Promise<void> {
  if (proxy) return;
  const cfg = vscode.workspace.getConfiguration('jproxy');
  const raw = await readRules();
  try {
    proxy = new ForwardProxy({
      port: cfg.get<number>('proxyPort') || 9981,
      mitm: cfg.get<boolean>('mitm') !== false,
      caDir: defaultCADir(),
      rules: raw,
      onCapture: (ctx) => {
        captures.push(ctx);
        treeProvider?.refresh();
        if (panel) postCaptures();
      },
      onLog: (message) => post({ kind: 'push', type: 'notice', message })
    });
    await proxy.listen();
  } catch (err) {
    proxy = undefined;
    void vscode.window.showErrorMessage(t('vscode.startFailed', { message: (err as Error).message }));
  }
  if (bar) syncStatusBar(bar);
  treeProvider?.refresh();
  postCaptures();
  postStatus();
}

async function stopProxy(bar?: vscode.StatusBarItem): Promise<void> {
  if (!proxy) return;
  const current = proxy;
  proxy = undefined;
  await current.close();
  if (bar) syncStatusBar(bar);
  treeProvider?.refresh();
  postCaptures();
  postStatus();
}

function pluginPayload() {
  return getPlugins().map((plugin) => ({
    name: plugin.name,
    version: plugin.version,
    ui: plugin.ui,
    operators: (plugin.operators || []).map((operator) => operator.name),
    scripts: Object.keys(plugin.scripts || {})
  }));
}

async function showInstallCaHint(): Promise<void> {
  const paths = await ensureCA(defaultCADir());
  const channel = vscode.window.createOutputChannel('jProxy CA');
  channel.appendLine(CertificateManager.installHint(paths));
  channel.show();
}

/** 宿主端请求分发：直接操作 engine / captures，不走 HTTP */
async function handleRequest(request: HostRequest): Promise<unknown> {
  switch (request.method) {
    case 'getStatus':
      return statusPayload();
    case 'getRules': {
      const { raw, values } = await currentRules();
      return { raw, values, validation: validateRules(raw, extraOperators()) };
    }
    case 'saveRules': {
      const validation = validateRules(request.raw, extraOperators());
      if (!validation.ok) {
        const error = new Error(t('vscode.rulesNotSaved')) as Error & { validation?: typeof validation };
        error.validation = validation;
        throw error;
      }
      const file = rulesFile();
      await fsp.mkdir(path.dirname(file), { recursive: true });
      await fsp.writeFile(file, request.raw, 'utf8');
      proxy?.engine.setRules(request.raw, request.values);
      return { ok: true, validation };
    }
    case 'validateRules':
      return validateRules(request.raw, extraOperators());
    case 'testPattern': {
      let matched = false;
      try {
        matched = testPattern(request.pattern, request.url);
      } catch {
        matched = false;
      }
      return { matched };
    }
    case 'getOperators':
      return { builtin: getOperatorReference(), custom: extraOperators() };
    case 'getPlugins':
      return pluginPayload();
    case 'getCaptures': {
      const items = captures.filter(request.query, 200).map(captureToSummary);
      return { total: captures.size, items };
    }
    case 'getCapture': {
      const ctx = captures.get(request.id2);
      if (!ctx) throw new Error('capture not found');
      const { values } = await currentRules();
      return {
        id: ctx.id,
        startedAt: ctx.startedAt,
        method: ctx.method,
        url: ctx.url,
        httpVersion: ctx.httpVersion,
        statusCode: ctx.statusCode,
        statusMessage: ctx.statusMessage,
        remoteIp: ctx.remoteIp,
        timing: ctx.timing,
        error: ctx.error,
        reqHeaders: ctx.reqHeaders,
        resHeaders: ctx.resHeaders,
        reqBody: ctx.reqBody ? ctx.reqBody.subarray(0, 256 * 1024).toString('utf8') : '',
        resBody: ctx.resBody ? ctx.resBody.subarray(0, 256 * 1024).toString('utf8') : '',
        reqBodySize: ctx.reqBody?.length ?? 0,
        resBodySize: ctx.resBody?.length ?? 0,
        matchedRules: ctx.matchedRules.map((rule) => ({
          id: rule.id,
          line: rule.line,
          raw: rule.raw,
          pattern: rule.pattern,
          operators: rule.operators.map((op) => op.name),
          valueRefs: Object.keys(values).filter((name) => rule.operators.some((op) => op.value.includes(`{${name}}`)))
        }))
      };
    }
    case 'deleteCapture':
      captures.remove(request.id2);
      treeProvider?.refresh();
      postCaptures();
      return { ok: true };
    case 'clearCaptures':
      captures.clear();
      treeProvider?.refresh();
      postCaptures();
      return { ok: true };
    case 'exportHar':
      return toHar(captures.filter(request.query, 500));
    case 'startProxy':
      await startProxy(statusBar);
      return statusPayload();
    case 'stopProxy':
      await stopProxy(statusBar);
      return statusPayload();
    case 'installCa':
      await showInstallCaHint();
      return { ok: true };
    default:
      throw new Error(`unknown method: ${(request as { method: string }).method}`);
  }
}

function dashboardHtml(bundle: string): string {
  const nonce = getNonce();
  const safeBundle = bundle.replace(/<\/script/gi, '<\\/script');
  // 首屏同步主题与语言，避免 bundle 执行前闪一下；默认跟随系统
  const bootstrap = `(function(){try{var r=document.documentElement;var m=localStorage.getItem('jproxy-theme');if(m!=='light'&&m!=='dark'&&m!=='auto')m='auto';var dark=m==='dark'||(m==='auto'&&window.matchMedia&&window.matchMedia('(prefers-color-scheme: dark)').matches);r.setAttribute('data-theme',dark?'dark':'light');r.style.colorScheme=dark?'dark':'light';var l=localStorage.getItem('jproxy-locale');if(!l){l=(navigator.language||'').toLowerCase().indexOf('zh')===0?'zh-CN':(navigator.language||'').toLowerCase().indexOf('en')===0?'en-US':'zh-CN';}else if(l!=='zh-CN'&&l!=='en-US'){l='zh-CN';}r.lang=l;}catch(e){}})();`;
  return `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>jProxy</title>
<script nonce="${nonce}">${bootstrap}</script>
</head><body>
<div id="root"></div>
<script nonce="${nonce}">${safeBundle}</script></body></html>`;
}

function showDashboard(context: vscode.ExtensionContext, nav?: NavigateRequest): void {
  const bundlePath = path.join(context.extensionPath, 'dist', 'webview.js');
  let bundle = '';
  try {
    bundle = fs.readFileSync(bundlePath, 'utf8');
  } catch {
    void vscode.window.showErrorMessage(t('vscode.bundleMissing'));
    return;
  }
  if (panel) {
    panel.reveal();
    postCaptures();
    postStatus();
    if (nav) postNavigate(nav);
    return;
  }
  webviewReady = false;
  panel = vscode.window.createWebviewPanel(VIEW_TYPE, 'jProxy', vscode.ViewColumn.Active, {
    enableScripts: true,
    retainContextWhenHidden: true,
    localResourceRoots: []
  });
  panel.webview.html = dashboardHtml(bundle);
  panel.webview.onDidReceiveMessage((message: WebviewMessage) => {
    void (async () => {
      if ('kind' in message) {
        if (message.kind === 'ready') {
          webviewReady = true;
          postCaptures();
          postStatus();
          flushNavigation();
          return;
        }
        setLocale(message.locale);
        syncStatusBar(statusBar);
        treeProvider?.refresh();
        return;
      }
      try {
        const result = await handleRequest(message);
        post({ kind: 'response', id: message.id, ok: true, result });
      } catch (err) {
        const error = err as Error & { validation?: RuleValidation };
        post({ kind: 'response', id: message.id, ok: false, error: error.message, validation: error.validation });
      }
    })();
  });
  panel.onDidDispose(() => {
    panel = undefined;
    webviewReady = false;
  });
  if (nav) postNavigate(nav);
  postCaptures();
}

let statusBar: vscode.StatusBarItem;

export function activate(context: vscode.ExtensionContext): void {
  statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
  statusBar.command = 'jproxy.showDashboard';
  syncStatusBar(statusBar);
  context.subscriptions.push(statusBar);
  statusBar.show();

  treeProvider = new CaptureTreeProvider();
  const tree = vscode.window.createTreeView('jproxy.captures', { treeDataProvider: treeProvider });
  context.subscriptions.push(tree);

  const commands: Array<[string, (...args: unknown[]) => Thenable<unknown> | void]> = [
    ['jproxy.startProxy', () => startProxy(statusBar)],
    ['jproxy.stopProxy', () => stopProxy(statusBar)],
    ['jproxy.restartProxy', async () => {
      await stopProxy(statusBar);
      await startProxy(statusBar);
    }],
    ['jproxy.showDashboard', (nav) => showDashboard(context, nav as NavigateRequest | undefined)],
    ['jproxy.openRules', async () => {
      const file = rulesFile();
      await fsp.mkdir(path.dirname(file), { recursive: true });
      try {
        await fsp.access(file);
      } catch {
        await fsp.writeFile(file, await readRules(), 'utf8');
      }
      const document = await vscode.workspace.openTextDocument(file);
      await vscode.window.showTextDocument(document);
    }],
    ['jproxy.installCa', () => showInstallCaHint()]
  ];
  for (const [id, handler] of commands) {
    context.subscriptions.push(vscode.commands.registerCommand(id, handler));
  }
}

export async function deactivate(): Promise<void> {
  if (proxy) {
    const current = proxy;
    proxy = undefined;
    await current.close();
  }
}
