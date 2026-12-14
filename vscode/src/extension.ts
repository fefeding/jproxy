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
  ensureCA
} from '@jproxy/core';
import type { RequestContext } from '@jproxy/core';
import type { HostMessage, WebviewMessage } from './protocol';

const VIEW_TYPE = 'jproxy.dashboard';
const captures = new CaptureStore();
let proxy: ForwardProxy | undefined;
let panel: vscode.WebviewPanel | undefined;
let treeProvider: CaptureTreeProvider | undefined;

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
    return '# jProxy 规则\n# 示例：example.com  resHeaders://{"x-from":"jproxy"}\n';
  }
}

interface CaptureItem {
  ctx: RequestContext;
}

class CaptureTreeProvider implements vscode.TreeDataProvider<CaptureItem> {
  private readonly emitter = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.emitter.event;

  refresh(): void {
    this.emitter.fire();
  }

  getTreeItem(element: CaptureItem): vscode.TreeItem {
    const item = new vscode.TreeItem(`${element.ctx.method} ${element.ctx.url}`, vscode.TreeItemCollapsibleState.None);
    item.description = String(element.ctx.statusCode);
    item.tooltip = `${element.ctx.method} ${element.ctx.url}\n命中规则：${element.ctx.matchedRules.map((r) => r.raw).join(', ') || '无'}`;
    item.command = { command: 'jproxy.showDashboard', title: '打开面板' };
    return item;
  }

  getChildren(): CaptureItem[] {
    return captures.list(80).map((ctx) => ({ ctx }));
  }
}

function post(message: HostMessage): void {
  void panel?.webview.postMessage(message);
}

function postCaptures(): void {
  post({ type: 'captures', items: captures.listJson(100) });
}

async function postState(): Promise<void> {
  post({
    type: 'state',
    running: !!proxy,
    port: proxy?.listeningPort || 0,
    rulesFile: rulesFile(),
    rules: await readRules()
  });
  postCaptures();
}

function syncStatusBar(bar: vscode.StatusBarItem): void {
  bar.text = proxy ? `$(radio-tower) jProxy :${proxy.listeningPort}` : '$(radio-tower) jProxy stopped';
  bar.tooltip = proxy ? 'jProxy 正在运行（点击打开面板）' : 'jProxy 未运行（点击打开面板）';
}

async function startProxy(bar?: vscode.StatusBarItem): Promise<void> {
  if (proxy) return;
  const cfg = vscode.workspace.getConfiguration('jproxy');
  const raw = await readRules();
  try {
    proxy = new ForwardProxy({
      port: cfg.get<number>('proxyPort') || 8899,
      mitm: cfg.get<boolean>('mitm') !== false,
      caDir: defaultCADir(),
      rules: raw,
      onCapture: (ctx) => {
        captures.push(ctx);
        treeProvider?.refresh();
        if (panel) postCaptures();
      },
      onLog: (message) => post({ type: 'notice', message })
    });
    await proxy.listen();
  } catch (err) {
    proxy = undefined;
    void vscode.window.showErrorMessage(`jProxy 启动失败：${(err as Error).message}`);
  }
  if (bar) syncStatusBar(bar);
  await postState();
}

async function stopProxy(bar?: vscode.StatusBarItem): Promise<void> {
  if (!proxy) return;
  const current = proxy;
  proxy = undefined;
  await current.close();
  if (bar) syncStatusBar(bar);
  await postState();
}

function dashboardHtml(bundle: string): string {
  const nonce = getNonce();
  const safeBundle = bundle.replace(/<\/script/gi, '<\\/script');
  return `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>jProxy Dashboard</title>
<style>
body{font:13px/1.5 var(--vscode-font-family);color:var(--vscode-foreground);padding:12px}
button{background:var(--vscode-button-background);color:var(--vscode-button-foreground);border:none;padding:5px 12px;cursor:pointer;margin-right:6px}
textarea{width:100%;min-height:300px;box-sizing:border-box;background:var(--vscode-editor-background);color:var(--vscode-editor-foreground);border:1px solid var(--vscode-panel-border);font:12px/1.5 var(--vscode-editor-font-family)}
table{width:100%;border-collapse:collapse}th,td{border-bottom:1px solid var(--vscode-panel-border);padding:4px;text-align:left}
.hidden{display:none}.muted{opacity:.7}.bar{display:flex;align-items:center;gap:8px;margin-bottom:10px}
</style></head><body>
<div class="bar"><b id="state">jProxy</b><button id="start">启动</button><button id="stop">停止</button><button id="refresh">刷新抓包</button><button id="clear">清空</button></div>
<div id="notice" class="muted"></div>
<div class="bar"><button id="tab-rules">规则</button><button id="tab-captures">抓包</button></div>
<section id="view-rules"><p class="muted" id="rules-path"></p><textarea id="rules"></textarea><p><button id="save">保存规则</button><span id="saved"></span></p></section>
<section id="view-captures" class="hidden"><table><thead><tr><th>方法</th><th>URL</th><th>状态</th><th>耗时</th></tr></thead><tbody id="rows"></tbody></table></section>
<script nonce="${nonce}">${safeBundle}</script></body></html>`;
}

function showDashboard(context: vscode.ExtensionContext): void {
  const bundlePath = path.join(context.extensionPath, 'dist', 'webview.js');
  let bundle = '';
  try {
    bundle = fs.readFileSync(bundlePath, 'utf8');
  } catch {
    void vscode.window.showErrorMessage('jProxy webview bundle 缺失，请先运行 npm run compile');
    return;
  }
  if (panel) {
    panel.reveal();
    void postState();
    return;
  }
  panel = vscode.window.createWebviewPanel(VIEW_TYPE, 'jProxy Dashboard', vscode.ViewColumn.Active, {
    enableScripts: true,
    localResourceRoots: []
  });
  panel.webview.html = dashboardHtml(bundle);
  panel.webview.onDidReceiveMessage((message: WebviewMessage) => {
    void (async () => {
      switch (message.type) {
        case 'saveRules': {
          const file = rulesFile();
          await fsp.mkdir(path.dirname(file), { recursive: true });
          await fsp.writeFile(file, message.raw, 'utf8');
          proxy?.engine.setRules(message.raw);
          post({ type: 'notice', message: `规则已保存：${file}` });
          break;
        }
        case 'start':
          await startProxy(statusBar);
          break;
        case 'stop':
          await stopProxy(statusBar);
          break;
        case 'clearCaptures':
          captures.clear();
          treeProvider?.refresh();
          postCaptures();
          break;
        case 'refresh':
          await postState();
          break;
        default:
          break;
      }
    })();
  });
  panel.onDidDispose(() => {
    panel = undefined;
  });
  void postState();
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

  const commands: Array<[string, () => Thenable<unknown> | void]> = [
    ['jproxy.startProxy', () => startProxy(statusBar)],
    ['jproxy.stopProxy', () => stopProxy(statusBar)],
    ['jproxy.restartProxy', async () => {
      await stopProxy(statusBar);
      await startProxy(statusBar);
    }],
    ['jproxy.showDashboard', () => showDashboard(context)],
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
    ['jproxy.installCa', async () => {
      const paths = await ensureCA(defaultCADir());
      const channel = vscode.window.createOutputChannel('jProxy CA');
      channel.appendLine(CertificateManager.installHint(paths));
      channel.show();
    }]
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
