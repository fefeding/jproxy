import * as vscode from 'vscode';
import crypto from 'node:crypto';
import http from 'node:http';
import type { Socket } from 'node:net';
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
  caInstallCommand,
  installCaCert,
  isCaTrusted,
  defaultRulesComment,
  captureToSummary,
  decodeCaptureBodyAsync,
  parseRules,
  parseCaptureImport,
  getOperatorReference,
  getPluginDescriptors,
  getPluginReport,
  loadPlugins,
  reloadPlugins,
  toHarAsync,
  validateRules,
  testPattern,
  acquireInstance,
  atomicWriteFile,
  controlPath,
  instanceInfoFromStatus,
  isPortInUseError,
  localInstanceIdentity,
  loadConfig,
  probePort,
  readInstance,
  readStopControl,
  releaseInstance,
  removeStopControl,
  requestInstanceStop,
  resolveStartPort,
  resolveRulesPaths,
  initializeRules,
  migrateLegacyRules,
  saveRules as saveRulesFile,
  watchRulesFile,
  ManageServer,
  JProxyApiClient,
  denyManagement,
  isLoopbackAddress,
  isManageRequest
} from '@jproxy/core';
import type { CaptureSummary, InstanceInfo, PortStatus, RequestContext, RuleValidation, RulesPaths } from '@jproxy/core';
import type { RuleOption } from '@jproxy/core/ui/console-app';
import { getLocale, setLocale, t } from '@jproxy/core/ui/i18n';
import { themeBootstrapScript } from '@jproxy/core/ui/theme';
import type { ResolvedMode } from '@jproxy/core/ui/theme';
import type { HostMessage, HostRequest, HostStatus, NavigateRequest, WebviewMessage } from './protocol';
import { LocalClient } from './local-client';
import { sendToAiChat } from './chat-bridge';

const VIEW_TYPE = 'jproxy.dashboard';
const captures = new CaptureStore();
const importedCaptures = new CaptureStore(1000);

let proxy: ForwardProxy | undefined;
let sharedClient: LocalClient | undefined;
let sharedInfo: InstanceInfo | undefined;
let panel: vscode.WebviewPanel | undefined;
let treeProvider: CaptureTreeProvider | undefined;
let manageServer: ManageServer | undefined;
let sharedServer: http.Server | undefined;
let sharedSockets: Set<Socket> | undefined;
let statusBar: vscode.StatusBarItem;
let webviewReady = false;
let pendingNavigation: NavigateRequest | undefined;
let unwatchRules: (() => void) | undefined;
let watchedRulesFile = '';
let unwatchControl: (() => void) | undefined;
let capturePollTimer: ReturnType<typeof setInterval> | undefined;
let detectTimer: ReturnType<typeof setInterval> | undefined;
let lastCaptures: CaptureSummary[] = [];
let lastCaptureCount = 0;
let captureSeq = 0;
let sharedFailures = 0;
let sharedRulesFile = '';
/** 由 core 统一解析出的本地规则路径（config.json 为准）；真正运行前由 initializeRulePaths 填充。 */
let localRulePaths: Required<RulesPaths> | undefined;
// 复用模式下从远端 /api/status 同步来的真实状态，避免 rules/rulesFile 显示为 0 / 本地路径。
let remoteStatus: Record<string, unknown> | undefined;
let detectInFlight: Promise<void> | undefined;
/** 实例状态代数：异步探测/启动/停止返回时据此丢弃过期结果。 */
let stateGeneration = 0;
let caOutput: vscode.OutputChannel | undefined;

// 宿主侧文案默认跟随 VSCode 显示语言；Webview 内切换语言后会同步覆盖这里。
setLocale((vscode.env.language || '').toLowerCase().startsWith('en') ? 'en-US' : 'zh-CN');

function getNonce(): string {
  return crypto.randomBytes(16).toString('hex');
}

/**
 * 编码工具的当前主题明暗（VS Code 及 Cursor/Windsurf/Trae/CodeBuddy 等派生工具均支持此 API）。
 * 高对比度主题按对应明暗归类，具体颜色仍由 webview 内的 --vscode-* 变量提供。
 */
function hostThemeMode(): ResolvedMode {
  const kind = vscode.window.activeColorTheme?.kind;
  return kind === vscode.ColorThemeKind.Light || kind === vscode.ColorThemeKind.HighContrastLight
    ? 'light'
    : 'dark';
}

function rulesFile(): string {
  // 复用已有实例时，以实例实际使用的规则文件为准（可能是 CLI 的 ~/.jproxy 或另一工作区）。
  if (sharedRulesFile) return sharedRulesFile;
  return localRulePaths?.rulesFile || path.join(os.homedir(), '.jproxy', 'rules.txt');
}

function valuesFile(): string {
  // 复用实例时 values 必须跟随该实例实际使用的规则文件目录，而不是本地 config.json 的路径。
  if (sharedRulesFile) return path.join(path.dirname(sharedRulesFile), 'values.json');
  return localRulePaths?.valuesFile || path.join(path.dirname(rulesFile()), 'values.json');
}

/**
 * 统一规则路径来源：显式配置（jproxy.rulesFile）> config.json > 默认 ~/.jproxy。
 * 不再按工作区隐式推导规则文件，避免同一用户在不同工作区/不同工具间看到"规则被重置"。
 * 旧工作区规则会由 migrateLegacyWorkspaceRules 迁移到统一路径，只读加载绝不写回。
 */
async function initializeRulePaths(): Promise<void> {
  const configured = vscode.workspace.getConfiguration('jproxy').get<string>('rulesFile');
  const explicit = configured ? { rulesFile: configured } : {};
  localRulePaths = await resolveRulesPaths(explicit);
}

/** 把旧版工作区默认路径的用户规则迁移到统一路径；仅在统一路径为空/默认模板时生效。 */
async function migrateLegacyWorkspaceRules(): Promise<void> {
  if (!localRulePaths) return;
  const configured = vscode.workspace.getConfiguration('jproxy').get<string>('rulesFile');
  if (configured) return; // 用户显式指定路径时尊重选择，不做自动迁移
  const folder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  if (!folder) return;
  const legacyDir = path.join(folder, '.jproxy');
  const migrated = await migrateLegacyRules(localRulePaths, [
    { rulesFile: path.join(legacyDir, 'rules.txt'), valuesFile: path.join(legacyDir, 'values.json') }
  ]);
  if (migrated) {
    void vscode.window.showInformationMessage(
      t('vscode.rulesMigrated', { from: migrated.rulesFile, to: localRulePaths.rulesFile })
    );
  }
}

function proxyPort(): number {
  return vscode.workspace.getConfiguration('jproxy').get<number>('proxyPort') || 9981;
}

/** 0（默认）= 不启动独立 h2c 监听器；仅把合法的正端口传给 ForwardProxy。 */
function configuredH2Port(): number {
  const value = vscode.workspace.getConfiguration('jproxy').get<number>('h2Port') || 0;
  return Number.isInteger(value) && value > 0 && value <= 65535 ? value : 0;
}

/**
 * 实际 h2c 监听端口，只报告真实运行状态：
 * - 本扩展启动的实例读 ForwardProxy.h2ListeningPort；
 * - 共享/CLI 实例仅从远端 /api/status 的 h2Port 回填，绝不把本地配置当成已启用。
 */
function runningH2Port(): number {
  if (proxy) return proxy.h2ListeningPort || 0;
  if (sharedClient && remoteStatus && typeof remoteStatus.h2Port === 'number') return remoteStatus.h2Port;
  return 0;
}

async function readRules(): Promise<string> {
  try {
    return await fsp.readFile(rulesFile(), 'utf8');
  } catch {
    return defaultRulesComment(getLocale());
  }
}

async function readStoredRules(): Promise<{ raw: string; values: Record<string, string> }> {
  let values: Record<string, string> = {};
  try {
    values = JSON.parse(await fsp.readFile(valuesFile(), 'utf8')) as Record<string, string>;
  } catch {
    values = {};
  }
  return { raw: await readRules(), values };
}

async function currentRules(): Promise<{ raw: string; values: Record<string, string> }> {
  if (sharedClient) {
    const data = await sharedClient.getRules();
    return { raw: data.raw, values: data.values || {} };
  }
  if (proxy) {
    const set = proxy.engine.getRuleSet();
    return { raw: set.raw, values: set.values };
  }
  return readStoredRules();
}

function extraOperators(): string[] {
  if (!proxy) return [];
  const builtin = new Set(getOperatorReference().map((ref) => ref.name));
  return proxy.engine.operatorNames().filter((name) => !builtin.has(name));
}

function isRunning(): boolean {
  return !!proxy || !!sharedClient;
}

function runningPort(): number {
  return proxy?.listeningPort || sharedInfo?.port || 0;
}

function ownerLabel(): 'cli' | 'vscode' | 'unknown' {
  if (sharedInfo) return sharedInfo.owner;
  if (proxy) return 'vscode';
  return 'unknown';
}

async function captureList(
  limit: number,
  rule?: string,
  source: 'live' | 'imported' = 'live',
  unmatched = false,
  pkg?: string
): Promise<{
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
}> {
  if (sharedClient) {
    const data = await sharedClient.getCaptures('', limit, rule, { source, unmatched, package: pkg });
    return {
      total: data.total,
      items: data.items as CaptureSummary[],
      ...(Array.isArray(data.ruleFacets) ? { ruleFacets: data.ruleFacets } : {}),
      ...(typeof data.unmatched === 'number' ? { unmatched: data.unmatched } : {}),
      ...(typeof data.liveMatching === 'number' ? { liveMatching: data.liveMatching } : {}),
      ...(typeof data.importedTotal === 'number' ? { importedTotal: data.importedTotal } : {}),
      ...(typeof data.importedMatching === 'number' ? { importedMatching: data.importedMatching } : {}),
      ...(Array.isArray(data.importTabs) ? { importTabs: data.importTabs } : {}),
      source,
      ...(pkg ? { package: pkg } : {})
    };
  }
  const store = source === 'imported' ? importedCaptures : captures;
  const liveFacets = captures.facets('');
  const importFacets = importedCaptures.facets('');
  return {
    total: store.size,
    items: store.filter('', limit, rule, unmatched, source === 'imported' ? pkg : undefined).map(captureToSummary),
    ruleFacets: liveFacets.rules,
    unmatched: liveFacets.unmatched,
    liveMatching: liveFacets.total,
    importedTotal: importedCaptures.size,
    importedMatching: importFacets.total,
    importTabs: importedCaptures.importPackages(),
    source,
    ...(pkg ? { package: pkg } : {})
  };
}

function findLocalCapture(id: string): { ctx: RequestContext; store: CaptureStore } | undefined {
  const live = captures.get(id);
  if (live) return { ctx: live, store: captures };
  const imported = importedCaptures.get(id);
  return imported ? { ctx: imported, store: importedCaptures } : undefined;
}

/** 本地实例未加载时也从已保存规则生成下拉框数据 */
async function localRuleOptions(): Promise<RuleOption[]> {
  const { raw } = await currentRules();
  return parseRules(raw, 'default', new Set(extraOperators())).rules.map((rule) => ({
    id: rule.id,
    line: rule.line,
    raw: rule.raw,
    pattern: rule.pattern,
    group: rule.group,
    enabled: rule.enabled,
    operators: rule.operators.map((entry) => entry.name)
  }));
}

interface ActionItem {
  id: string;
  label: string;
  icon: string;
  command: string;
  args?: NavigateRequest[];
  tooltip?: string;
}

/** 左侧只保留导航菜单；抓包记录全部在右侧控制台页面展示。 */
class CaptureTreeProvider implements vscode.TreeDataProvider<ActionItem> {
  private readonly emitter = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.emitter.event;

  refresh(): void {
    this.emitter.fire();
  }

  getTreeItem(element: ActionItem): vscode.TreeItem {
    const item = new vscode.TreeItem(element.label, vscode.TreeItemCollapsibleState.None);
    item.id = element.id;
    item.iconPath = new vscode.ThemeIcon(element.icon);
    item.tooltip = element.tooltip || element.label;
    item.command = { command: element.command, title: element.label, arguments: element.args };
    item.contextValue = `jproxy.action.${element.id}`;
    return item;
  }

  getChildren(element?: ActionItem): ActionItem[] {
    if (element) return [];
    const running = isRunning();
    const port = runningPort();
    const navItem = (id: string, label: string, view: NavigateRequest['view'], icon: string): ActionItem => ({
      id: `view-${id}`,
      label,
      icon,
      command: 'jproxy.showDashboard',
      args: [{ view }],
      tooltip: label
    });
    return [
      {
        id: 'status',
        label: running ? t('vscode.statusRunningLabel', { port }) : t('vscode.statusStoppedLabel'),
        icon: running ? 'radio-tower' : 'circle-slash',
        command: 'jproxy.showDashboard',
        args: [{ view: 'overview' }],
        tooltip: running ? t('vscode.runningTooltip') : t('vscode.stoppedTooltip')
      },
      navItem('overview', t('nav.overview'), 'overview', 'dashboard'),
      navItem('rules', t('nav.rules'), 'rules', 'edit'),
      navItem('captures', t('nav.captures'), 'captures', 'list-unordered'),
      navItem('plugins', t('nav.plugins'), 'plugins', 'extensions'),
      navItem('docs', t('nav.docs'), 'docs', 'book')
    ];
  }
}

function post(message: HostMessage): void {
  void panel?.webview.postMessage(message);
}

function postCaptures(): void {
  const seq = ++captureSeq;
  void captureList(200)
    .then(({ total, items }) => {
      if (seq !== captureSeq) return; // 丢弃过期响应，避免删除后旧数据“复活”
      lastCaptures = items;
      lastCaptureCount = total;
      post({ kind: 'push', type: 'captures', items });
    })
    .catch(() => {
      // 复用模式下远端抓包读取失败，计入探活失败以触发自愈。
      if (sharedClient && seq === captureSeq) noteSharedFailure();
    });
}

function postRules(): void {
  void currentRules()
    .then(({ raw, values }) => {
      post({ kind: 'push', type: 'rules', raw, values, validation: validateRules(raw, extraOperators(), Object.keys(values)) });
    })
    .catch(() => undefined);
}

function postStatus(): void {
  post({ kind: 'push', type: 'status', ...statusPayload() });
  treeProvider?.refresh();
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
  const running = isRunning();
  const shared = !!sharedClient;
  const remote = shared ? remoteStatus : undefined;
  const remotePaused = remote && typeof remote.capturesPaused === 'boolean' ? remote.capturesPaused : undefined;
  const remoteNum = (key: string): number | undefined =>
    remote && typeof remote[key] === 'number' ? (remote[key] as number) : undefined;
  const remoteStr = (key: string): string | undefined =>
    remote && typeof remote[key] === 'string' ? (remote[key] as string) : undefined;
  const remoteBool = (key: string): boolean | undefined =>
    remote && typeof remote[key] === 'boolean' ? (remote[key] as boolean) : undefined;
  return {
    running,
    port: runningPort(),
    h2Port: runningH2Port(),
    managePort: remoteNum('managePort') || (running ? runningPort() : 0),
    sharedPort: running ? (remoteBool('sharedPort') ?? true) : undefined,
    rulesFile: rulesFile(),
    rules: proxy ? proxy.engine.getRuleSet().rules.length : (remoteNum('rules') ?? 0),
    captures: shared ? (remoteNum('captures') ?? lastCaptureCount) : captures.size,
    // 复用实例尚未同步到状态时不报 false，避免覆盖 UI 刚恢复的暂停偏好。
    capturesPaused: remotePaused ?? (shared ? undefined : captures.isPaused),
    // 仅远端明确支持（CLI 实例）时展示系统代理控件；编辑器扩展宿主不提供 OS 代理设置。
    systemProxySupported: shared ? (remoteBool('systemProxySupported') ?? ownerLabel() === 'cli') : false,
    mitm: proxy ? proxy.isMitmEnabled : (remoteBool('mitm') ?? false),
    pid: sharedInfo?.pid || process.pid,
    owner: ownerLabel(),
    shared,
    app: remoteStr('app') || sharedInfo?.app,
    host: remoteStr('host') || sharedInfo?.host,
    workspace: remoteStr('workspace') || sharedInfo?.workspace
  };
}

function syncStatusBar(bar: vscode.StatusBarItem): void {
  const running = isRunning();
  bar.text = running ? t('vscode.statusRunning', { port: runningPort() }) : t('vscode.statusStopped');
  bar.tooltip = running
    ? sharedClient
      ? t('vscode.runningTooltipShared')
      : t('vscode.runningTooltip')
    : t('vscode.stoppedTooltip');
}

const SHARED_FAILURE_LIMIT = 3;

async function probeShared(): Promise<void> {
  const client = sharedClient;
  const info = sharedInfo;
  if (!client) return;
  try {
    const status = await client.getStatus();
    // 探测期间实例可能已切换/停止，过期响应不得覆盖当前状态或触发失败计数。
    if (sharedClient !== client || sharedInfo !== info) return;
    remoteStatus = status;
    const port = typeof status.port === 'number' ? status.port : 0;
    if (port && port !== client.port) {
      noteSharedFailure();
      return; // 端口上的实例已换，交给失败路径处理
    }
    sharedFailures = 0;
    const rf = typeof status.rulesFile === 'string' ? status.rulesFile : '';
    if (rf && rf !== sharedRulesFile) {
      sharedRulesFile = rf;
      setupRulesWatcher(); // 规则文件随远端实例切换
    }
    postStatus(); // 同步真实 rules/captures 到 webview
  } catch {
    if (sharedClient === client && sharedInfo === info) noteSharedFailure();
  }
}

function noteSharedFailure(): void {
  if (!sharedClient) return;
  sharedFailures += 1;
  if (sharedFailures >= SHARED_FAILURE_LIMIT) void detachSharedInstance();
}

/** 远端实例消失后清理共享状态，回到“未运行”，避免永久显示陈旧的运行中。 */
async function detachSharedInstance(): Promise<void> {
  if (!sharedClient) return;
  stateGeneration += 1;
  const info = sharedInfo;
  sharedClient = undefined;
  sharedInfo = undefined;
  remoteStatus = undefined;
  sharedRulesFile = '';
  sharedFailures = 0;
  stopCapturePolling();
  // 只清理仍指向该实例的孤儿锁，避免误删新启动的实例。
  if (info) await releaseInstance(info.pid);
  setupRulesWatcher();
  lastCaptures = [];
  lastCaptureCount = 0;
  captureSeq += 1;
  if (statusBar) syncStatusBar(statusBar);
  postCaptures();
  postStatus();
}

function startCapturePolling(): void {
  if (capturePollTimer) return;
  capturePollTimer = setInterval(() => {
    void postCaptures();
    void probeShared();
  }, 2000);
}

function stopCapturePolling(): void {
  if (capturePollTimer) clearInterval(capturePollTimer);
  capturePollTimer = undefined;
}

async function closeLocalProxy(): Promise<void> {
  stateGeneration += 1;
  const current = proxy;
  const manage = manageServer;
  const server = sharedServer;
  const sockets = sharedSockets;
  proxy = undefined;
  manageServer = undefined;
  sharedServer = undefined;
  sharedSockets = undefined;
  for (const socket of sockets || []) socket.destroy();
  await Promise.all([
    server?.listening ? new Promise<void>((resolve) => server.close(() => resolve())) : Promise.resolve(),
    manage?.close().catch(() => undefined),
    current?.close().catch(() => undefined)
  ]);
  await releaseInstance(process.pid);
}

async function startProxy(bar?: vscode.StatusBarItem): Promise<void> {
  if (isRunning()) return;
  await loadPlugins();
  stateGeneration += 1; // 使启动前进行中的实例探测结果作废
  // 用户可能在 activate 的路径初始化完成前就点击启动，这里再确保一次。
  if (!localRulePaths) await initializeRulePaths();
  const basePort = proxyPort();
  const folder = vscode.workspace.workspaceFolders?.[0];
  const identity = localInstanceIdentity('vscode', {
    app: (vscode.env as { appName?: string }).appName || 'VS Code',
    workspace: folder ? path.basename(folder.uri.fsPath) : undefined
  });
  let scanPort = basePort;
  for (;;) {
    // 与 CLI 共用确定性回退序列，保证多窗口/CLI 收敛到同一个新端口。
    const resolution = await resolveStartPort(scanPort);
    if (resolution.existing) {
      attachShared(resolution.existing);
      break;
    }
    const port = resolution.port;
    let created: ForwardProxy | undefined;
    let manage: ManageServer | undefined;
    let shared: http.Server | undefined;
    let sockets: Set<Socket> | undefined;
    try {
      const stored = await readStoredRules();
      const manageToken = crypto.randomBytes(16).toString('hex');
      const instance = await acquireInstance({
        pid: process.pid,
        port,
        startedAt: Date.now(),
        rulesFile: rulesFile(),
        manageToken,
        ...identity
      });
      if (instance.pid !== process.pid) {
        attachShared(instance);
        break;
      }
      const h2Port = configuredH2Port();
      created = new ForwardProxy({
        port,
        // 0 = 禁用：不要传 h2Port，否则核心会启动系统分配端口的 h2c 监听器。
        ...(h2Port > 0 ? { h2Port } : {}),
        mitm: vscode.workspace.getConfiguration('jproxy').get<boolean>('mitm') !== false,
        caDir: defaultCADir(),
        rules: stored.raw,
        values: stored.values,
        onCapture: (ctx) => {
          captures.push(ctx);
          if (panel) postCaptures();
        },
        onLog: (message) => post({ kind: 'push', type: 'notice', message })
      });
      await created.init();
      // 与 CLI 一样在代理端口共享管理端：/api/status 让其他 VS Code 窗口能识别并复用本实例，
      // 同时提供 /api/captures、/api/rules 等接口供共享模式使用。
      manage = new ManageServer({
        port,
        host: '127.0.0.1',
        caDir: defaultCADir(),
        requireToken: true,
        manageToken,
        engine: created.engine,
        captures,
        importedCaptures,
        onRulesChanged: (raw, values) => saveRulesFile(raw, values, { rulesFile: rulesFile(), valuesFile: valuesFile() }),
        actions: {
          setMitm: async (enabled) => {
            await created?.setMitm(enabled);
            await vscode.workspace.getConfiguration('jproxy').update('mitm', enabled, vscode.ConfigurationTarget.Global);
            postStatus();
          },
          getMitm: () => created?.isMitmEnabled ?? false
        },
        getStatus: () => ({
          port: created!.listeningPort,
          managePort: created!.listeningPort,
          sharedPort: true,
          h2Port: created!.h2ListeningPort,
          pid: process.pid,
          rulesFile: rulesFile(),
          systemProxySupported: false,
          ...identity
        })
      });
      shared = http.createServer();
      sockets = created.attach(
        shared,
        (req, res) => {
          if (!isLoopbackAddress(req.socket.remoteAddress)) return denyManagement(req, res);
          void manage!.handle(req, res);
        },
        (req) => isManageRequest(req, port)
      );
      try {
        await new Promise<void>((resolve, reject) => {
          shared!.once('error', reject);
          shared!.listen(port, '127.0.0.1', resolve);
        });
      } catch (err) {
        await created.close().catch(() => undefined);
        throw err;
      }
      const address = shared.address();
      const actualPort = typeof address === 'object' && address ? address.port : port;
      created.setListeningPort(actualPort);
      manage.setListeningPort(actualPort);
      await created.listenH2c();
      proxy = created;
      manageServer = manage;
      sharedServer = shared;
      sharedSockets = sockets;
      if (actualPort !== basePort) {
        void vscode.window.showInformationMessage(t('vscode.portFallback', { requested: basePort, port: actualPort }));
      }
      break;
    } catch (err) {
      for (const socket of sockets || []) socket.destroy();
      await Promise.all([
        shared?.listening ? new Promise<void>((resolve) => shared!.close(() => resolve())) : Promise.resolve(),
        manage?.close().catch(() => undefined),
        created?.close().catch(() => undefined)
      ]);
      if (port > 0 && isPortInUseError(err)) {
        let next: Awaited<ReturnType<typeof resolveStartPort>> | undefined;
        try {
          next = await resolveStartPort(port);
        } catch {
          // 回退区间已无可用端口时落到下方失败处理，避免抛出未捕获异常
        }
        if (next) {
          if (next.existing) {
            attachShared(next.existing);
            break;
          }
          scanPort = next.port > port ? next.port : port + 1;
          continue;
        }
      }
      proxy = undefined;
      manageServer = undefined;
      sharedServer = undefined;
      sharedSockets = undefined;
      sharedClient = undefined;
      sharedInfo = undefined;
      remoteStatus = undefined;
      sharedRulesFile = '';
      sharedFailures = 0;
      stopCapturePolling();
      setupRulesWatcher();
      await releaseInstance(process.pid);
      void vscode.window.showErrorMessage(t('vscode.startFailed', { message: (err as Error).message }));
      break;
    }
  }
  if (bar) syncStatusBar(bar);
  postCaptures();
  postStatus();
}

async function stopProxy(bar?: vscode.StatusBarItem): Promise<void> {
  if (!isRunning()) return;
  stateGeneration += 1;
  if (sharedClient) {
    const info = sharedInfo;
    // 自动发现的非配置端口 CLI（如 npm run dev）并非本扩展启动；直接 SIGTERM 会误杀用户进程。
    if (info && info.owner === 'cli' && info.port !== proxyPort()) {
      const action = t('vscode.stopSharedCliAction');
      const choice = await vscode.window.showWarningMessage(
        t('vscode.stopSharedCliConfirm', { port: info.port }),
        { modal: true },
        action
      );
      if (choice !== action) return;
    }
    sharedClient = undefined;
    sharedInfo = undefined;
    remoteStatus = undefined;
    sharedRulesFile = '';
    sharedFailures = 0;
    stopCapturePolling();
    setupRulesWatcher();
    if (info) {
      const result = await requestInstanceStop(info, process.pid);
      if (result === 'requested') void vscode.window.showInformationMessage(t('vscode.stopRequested'));
    }
  } else {
    await closeLocalProxy();
  }
  if (bar) syncStatusBar(bar);
  postCaptures();
  postStatus();
}

async function handleStopControl(): Promise<void> {
  const control = await readStopControl();
  if (!control || control.action !== 'stop' || control.pid !== process.pid) return;
  // 本地实例已关闭时也要清理属于自己的停止指令，避免残留文件反复触发。
  if (proxy && control.port !== runningPort()) return;
  await removeStopControl(control.id);
  if (!proxy) return;
  await closeLocalProxy();
  if (statusBar) syncStatusBar(statusBar);
  postCaptures();
  postStatus();
}

function setupRulesWatcher(): void {
  const file = rulesFile();
  const values = valuesFile();
  const key = `${file}|${values}`;
  if (unwatchRules && watchedRulesFile === key) return;
  unwatchRules?.();
  watchedRulesFile = key;
  unwatchRules = watchRulesFile([file, values], () => void handleRulesChanged(file));
}

async function handleRulesChanged(file: string): Promise<void> {
  if (file !== rulesFile()) return;
  if (sharedClient) {
    // 远端保存规则会同时写 rules/values，watch 到任一变化后向远端拉取最新状态。
    try {
      const data = await sharedClient.getRules();
      post({ kind: 'push', type: 'rules', raw: data.raw, values: data.values || {}, validation: data.validation as RuleValidation });
      void probeShared();
    } catch {
      noteSharedFailure();
    }
    return;
  }
  if (!proxy) return;
  const stored = await readStoredRules();
  proxy.engine.setRules(stored.raw, stored.values);
  postRules();
}

/** 挂接到已运行实例：初始化共享状态并立即探活一次，拿到真实归属与规则信息。 */
function attachShared(info: InstanceInfo): void {
  stateGeneration += 1;
  sharedInfo = info;
  sharedClient = new LocalClient(info.port, info.manageToken);
  remoteStatus = undefined;
  sharedRulesFile = info.rulesFile || '';
  sharedFailures = 0;
  setupRulesWatcher();
  startCapturePolling();
  void probeShared();
  if (statusBar) syncStatusBar(statusBar);
  postCaptures();
  postStatus();
}

/** 探测本机 jProxy 实例：配置端口 → 实例锁/CLI 配置端口 → 统一回退序列，兼容 9981 被占用后自动换端口。 */
async function detectExistingInstance(): Promise<void> {
  if (isRunning()) return;
  if (detectInFlight) return detectInFlight;
  const generation = stateGeneration;
  const fresh = (): boolean => generation === stateGeneration && !isRunning();
  const tryAttach = async (port: number, status: PortStatus): Promise<boolean> => {
    if (!status.jproxy) return false;
    // /api/status 已证明实例存活；从磁盘锁补回管理令牌，避免共享模式 403。
    const lock = await readInstance();
    const info = instanceInfoFromStatus(port, status, lock);
    if (!info) return false;
    attachShared(info);
    return true;
  };
  detectInFlight = (async () => {
    const configured = proxyPort();
    const ports = new Set<number>([configured]);
    const info = await readInstance();
    if (!fresh()) return;
    if (info && info.port > 0) ports.add(info.port);
    try {
      const configPort = (await loadConfig()).port;
      if (configPort > 0) ports.add(configPort);
    } catch {
      /* 配置文件缺失时忽略 */
    }
    for (const port of ports) {
      if (!fresh()) return;
      const status = await probePort(port);
      if (!fresh()) return;
      if (await tryAttach(port, status)) return;
    }
    // 9981 被其他进程占用时，实例会按与启动相同的确定性序列后移；遇到第一个空闲端口即停。
    try {
      const fallback = await resolveStartPort(configured);
      if (!fresh()) return;
      if (fallback.existing) attachShared(fallback.existing);
    } catch {
      // 回退区间全部被占用或探测失败时保持未连接状态；该函数常被 void 调用，不能产生未处理 rejection。
    }
  })().finally(() => {
    detectInFlight = undefined;
  });
  return detectInFlight;
}

/** 定期发现其他窗口/CLI 启动或停止的实例，保证多窗口状态一致。 */
function startInstanceDetection(): void {
  if (detectTimer) return;
  detectTimer = setInterval(() => {
    if (!isRunning()) void detectExistingInstance();
  }, 2000);
}

function stopInstanceDetection(): void {
  if (detectTimer) clearInterval(detectTimer);
  detectTimer = undefined;
}

function pluginPayload() {
  return getPluginDescriptors();
}

async function showInstallCaHint(): Promise<unknown> {
  const paths = await ensureCA(defaultCADir());
  const result = await installCaCert(paths);
  caOutput ||= vscode.window.createOutputChannel('jProxy CA');
  caOutput.appendLine(`${result.message}\n当前系统命令：${result.command}\n\n${CertificateManager.installHint(paths)}`);
  caOutput.show();
  void vscode.window.showInformationMessage(result.message);
  return result;
}

async function getCaInfo(): Promise<unknown> {
  const paths = await ensureCA(defaultCADir());
  const cert = await fsp.readFile(paths.cert, 'utf8');
  return {
    cert,
    path: paths.cert,
    platform: process.platform,
    command: caInstallCommand(paths),
    trusted: await isCaTrusted(paths)
  };
}

/** 复用 CLI 实例时把 UI 操作转发给管理 API（LocalClient 只覆盖已有只读/规则接口）。 */
async function remoteAction(route: string, body: unknown): Promise<unknown> {
  const client = sharedClient;
  if (!client) throw new Error('no shared instance');
  const payload = JSON.stringify(body);
  return new Promise<unknown>((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: client.port,
        path: route,
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': String(Buffer.byteLength(payload)),
          ...(sharedInfo?.manageToken ? { 'x-jproxy-token': sharedInfo.manageToken } : {})
        }
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          if ((res.statusCode || 0) >= 200 && (res.statusCode || 0) < 300) {
            try {
              return resolve(text ? JSON.parse(text) : undefined);
            } catch {
              return resolve(undefined);
            }
          }
          let message = '';
          try {
            message = (JSON.parse(text) as { message?: string }).message || '';
          } catch {
            /* 非 JSON 响应忽略 */
          }
          reject(new Error(message || `local jProxy returned ${res.statusCode}`));
          return;
        });
      }
    );
    req.setTimeout(2000, () => req.destroy(new Error('local jProxy request timed out')));
    req.once('error', reject);
    req.write(payload);
    req.end();
  });
}

/** 复用 CLI 实例时读取管理 API 的 GET 接口 */
async function remoteGet(route: string): Promise<unknown> {
  const client = sharedClient;
  if (!client) throw new Error('no shared instance');
  return new Promise<unknown>((resolve, reject) => {
    const req = http.get(
      {
        host: '127.0.0.1',
        port: client.port,
        path: route,
        ...(sharedInfo?.manageToken ? { headers: { 'x-jproxy-token': sharedInfo.manageToken } } : {})
      },
      (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        if ((res.statusCode || 0) >= 200 && (res.statusCode || 0) < 300) {
          try {
            return resolve(text ? JSON.parse(text) : undefined);
          } catch {
            return resolve(undefined);
          }
        }
        let message = '';
        try {
          message = (JSON.parse(text) as { message?: string }).message || '';
        } catch {
          /* 非 JSON 响应忽略 */
        }
        reject(new Error(message || `local jProxy returned ${res.statusCode}`));
      });
    });
    req.setTimeout(2000, () => req.destroy(new Error('local jProxy request timed out')));
    req.once('error', reject);
  });
}

async function handleRemoteRequest(request: HostRequest): Promise<unknown> {
  const client = sharedClient!;
  switch (request.method) {
    case 'getStatus':
      return statusPayload();
    case 'getRules':
      return client.getRules();
    case 'saveRules': {
      // 远端保存会写 rules/values 触发 watcher 推送最新规则与校验，避免重复推送/toast。
      return client.saveRules(request.raw, request.values);
    }
    case 'validateRules':
      return client.validateRules(request.raw, request.values);
    case 'testPattern':
      return client.testPattern(request.pattern, request.url);
    case 'getOperators':
      return client.getOperators();
    case 'getPlugins':
      return client.getPlugins();
    case 'getPluginStatus':
      return client.getPluginStatus();
    case 'reloadPlugins':
      return client.reloadPlugins();
    case 'getCaptures':
      return client.getCaptures(request.query, 200, request.rule, {
        source: request.source,
        unmatched: request.unmatched,
        package: request.package
      });
    case 'importCaptures': {
      const result = await client.importCaptures(request.content, request.filename);
      postCaptures();
      return result;
    }
    case 'getCapture':
      return client.getCapture(request.id2);
    case 'deleteCapture': {
      const result = await client.deleteCapture(request.id2);
      postCaptures();
      return result ?? { ok: true };
    }
    case 'clearCaptures': {
      const result = await client.clearCaptures(request.source, request.package);
      postCaptures();
      return result ?? { ok: true };
    }
    case 'exportHar':
      return client.exportHar(request.query, request.rule, request.ids, {
        source: request.source,
        unmatched: request.unmatched,
        package: request.package
      });
    case 'startProxy':
      return statusPayload();
    case 'stopProxy':
      await stopProxy(statusBar);
      return statusPayload();
    case 'installCa':
      return remoteAction('/api/ca/install', {});
    case 'getCaInfo':
      return remoteGet('/api/ca');
    case 'setMitm': {
      const result = await remoteAction('/api/mitm', { enabled: request.enabled });
      // 远端 MITM 状态先同步到 remoteStatus，再推送，避免界面继续显示旧值。
      await probeShared();
      postStatus();
      return result ?? { ok: true };
    }
    case 'setSystemProxy':
      await remoteAction('/api/system-proxy', { address: request.address });
      return { ok: true };
    case 'setCapturePaused':
      await remoteAction('/api/captures/pause', { paused: request.paused });
      postStatus();
      return { ok: true };
    default:
      throw new Error(`unknown method: ${(request as { method: string }).method}`);
  }
}

/** 宿主端请求分发：本地实例直接操作 engine / captures，复用实例时走管理 API */
async function handleRequest(request: HostRequest): Promise<unknown> {
  if (sharedClient) return handleRemoteRequest(request);
  switch (request.method) {
    case 'getStatus':
      return statusPayload();
    case 'getRules': {
      const { raw, values } = await currentRules();
      return {
        raw,
        values,
        rules: await localRuleOptions(),
        validation: validateRules(raw, extraOperators(), Object.keys(values))
      };
    }
    case 'saveRules': {
      const validation = validateRules(request.raw, extraOperators(), Object.keys(request.values || {}));
      if (!validation.ok) {
        const error = new Error(t('vscode.rulesNotSaved')) as Error & { validation?: typeof validation };
        error.validation = validation;
        throw error;
      }
      await saveRulesFile(request.raw, request.values, { rulesFile: rulesFile(), valuesFile: valuesFile() });
      proxy?.engine.setRules(request.raw, request.values);
      return { ok: true, validation };
    }
    case 'validateRules':
      return validateRules(request.raw, extraOperators(), Object.keys(request.values || {}));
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
    case 'getPluginStatus':
      return getPluginReport();
    case 'reloadPlugins': {
      const result = await reloadPlugins({ engine: proxy?.engine });
      postRules();
      return { ...result.report, plugins: result.plugins };
    }
    case 'getCaptures':
      return captureList(200, request.rule, request.source, request.unmatched, request.package);
    case 'importCaptures': {
      const packageName = request.filename?.trim() || `import-${Date.now()}`;
      const result = parseCaptureImport(request.content, { source: packageName });
      importedCaptures.removeWhere((ctx) => (ctx.importSource || 'imported') === packageName);
      for (const ctx of result.captures) importedCaptures.push(ctx);
      postCaptures();
      return {
        ok: true,
        format: result.format,
        imported: result.captures.length,
        total: result.total,
        skipped: result.skipped,
        source: packageName,
        package: packageName,
        stored: importedCaptures.size,
        importTabs: importedCaptures.importPackages()
      };
    }
    case 'getCapture': {
      const found = findLocalCapture(request.id2);
      if (!found) throw new Error('capture not found');
      const ctx = found.ctx;
      const { values } = await currentRules();
      const [reqDecoded, resDecoded] = await Promise.all([
        decodeCaptureBodyAsync(ctx.reqBody, ctx.reqHeaders),
        decodeCaptureBodyAsync(ctx.resBody, ctx.resHeaders)
      ]);
      return {
        id: ctx.id,
        startedAt: ctx.startedAt,
        method: ctx.method,
        url: ctx.url,
        httpVersion: ctx.httpVersion,
        statusCode: ctx.statusCode,
        statusMessage: ctx.statusMessage,
        remoteIp: ctx.remoteIp,
        clientPort: ctx.clientPort,
        targetIp: ctx.targetIp,
        targetPort: ctx.targetPort,
        upstreamUrl: ctx.upstreamUrl,
        upstreamProxy: ctx.upstreamProxy,
        timing: ctx.timing,
        error: ctx.error,
        imported: !!ctx.imported,
        ...(ctx.imported ? {
          importSource: ctx.importSource,
          importFormat: ctx.importFormat,
          importedAt: ctx.importedAt
        } : {}),
        reqHeaders: reqDecoded.headers,
        resHeaders: resDecoded.headers,
        reqBody: reqDecoded.text,
        resBody: resDecoded.text,
        reqBase64: reqDecoded.base64,
        resBase64: resDecoded.base64,
        reqBinary: reqDecoded.isBinary,
        resBinary: resDecoded.isBinary,
        ...(reqDecoded.truncated ? { reqTruncated: true } : {}),
        ...(resDecoded.truncated ? { resTruncated: true } : {}),
        ...(reqDecoded.encoding ? { reqEncoding: reqDecoded.encoding } : {}),
        ...(resDecoded.encoding ? { resEncoding: resDecoded.encoding } : {}),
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
    case 'deleteCapture': {
      const found = findLocalCapture(request.id2);
      found?.store.remove(request.id2);
      postCaptures();
      return { ok: true };
    }
    case 'clearCaptures': {
      if (request.source === 'imported') {
        if (request.package) {
          importedCaptures.removeWhere((ctx) => (ctx.importSource || 'imported') === request.package);
        } else {
          importedCaptures.clear();
        }
      } else {
        captures.clear();
      }
      postCaptures();
      return { ok: true };
    }
    case 'exportHar': {
      const store = request.source === 'imported' ? importedCaptures : captures;
      return toHarAsync(
        request.ids?.length
          ? store.pick(request.ids)
          : store.filter(request.query, 500, request.rule, !!request.unmatched, request.source === 'imported' ? request.package : undefined),
        undefined,
        !!request.ids?.length
      );
    }
    case 'startProxy':
      await startProxy(statusBar);
      return statusPayload();
    case 'stopProxy':
      await stopProxy(statusBar);
      return statusPayload();
    case 'installCa':
      return showInstallCaHint();
    case 'getCaInfo':
      return getCaInfo();
    case 'setMitm': {
      await proxy?.setMitm(request.enabled);
      await vscode.workspace.getConfiguration('jproxy').update('mitm', request.enabled, vscode.ConfigurationTarget.Global);
      postStatus();
      return statusPayload();
    }
    case 'setSystemProxy':
      // VSCode 没有设置系统代理的宿主 API；复用 CLI 实例时走上面的管理 API。
      // 抛出提示让界面展示错误 toast，避免误报「已设置」。
      throw new Error(t('overview.systemProxyHint'));
    case 'setCapturePaused':
      captures.setPaused(request.paused);
      postStatus();
      return { ok: true };
    default:
      throw new Error(`unknown method: ${(request as { method: string }).method}`);
  }
}

function dashboardHtml(bundle: string, hostMode: ResolvedMode): string {
  const nonce = getNonce();
  const safeBundle = bundle.replace(/<\/script/gi, '<\\/script');
  // 首屏同步主题与语言，避免 bundle 执行前闪一下；auto 跟随编码工具主题
  const themeBoot = themeBootstrapScript(hostMode);
  const localeBoot = `(function(){try{var r=document.documentElement;var l=localStorage.getItem('jproxy-locale');if(!l){l=(navigator.language||'').toLowerCase().indexOf('zh')===0?'zh-CN':(navigator.language||'').toLowerCase().indexOf('en')===0?'en-US':'zh-CN';}else if(l!=='zh-CN'&&l!=='en-US'){l='zh-CN';}r.lang=l;}catch(e){}})();`;
  const bootstrap = `${themeBoot}${localeBoot}`;
  return `<!DOCTYPE html>
<html lang="zh-CN" data-host-theme="${hostMode}"><head><meta charset="utf-8">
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
    post({ kind: 'push', type: 'theme', mode: hostThemeMode() }); // 面板隐藏期间可能已切换工具主题
    void (async () => {
      await detectExistingInstance(); // 面板隐藏期间其他窗口/CLI 可能已启动代理
      postCaptures();
      postStatus();
    })();
    if (nav) postNavigate(nav);
    return;
  }
  webviewReady = false;
  panel = vscode.window.createWebviewPanel(VIEW_TYPE, 'jProxy', vscode.ViewColumn.Active, {
    enableScripts: true,
    retainContextWhenHidden: true,
    localResourceRoots: []
  });
  panel.webview.html = dashboardHtml(bundle, hostThemeMode());
  panel.webview.onDidReceiveMessage((message: WebviewMessage) => {
    void (async () => {
      if ('kind' in message) {
        if (message.kind === 'ready') {
          webviewReady = true;
          await detectExistingInstance();
          postCaptures();
          postStatus();
          flushNavigation();
          return;
        }
        if (message.kind === 'aiChat') {
          try {
            await sendToAiChat(message.text);
          } catch (err) {
            void vscode.window.showErrorMessage(`jProxy: ${(err as Error).message}`);
          }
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

export function activate(context: vscode.ExtensionContext): void {
  statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
  statusBar.command = 'jproxy.showDashboard';
  syncStatusBar(statusBar);
  context.subscriptions.push(statusBar);
  statusBar.show();

  treeProvider = new CaptureTreeProvider();
  context.subscriptions.push(vscode.window.createTreeView('jproxy.dashboard', { treeDataProvider: treeProvider }));

  // 路径必须先于 watcher / 面板 / 实例探测初始化，否则会短暂监听旧的工作区默认路径。
  void (async () => {
    await initializeRulePaths();
    await loadPlugins();
    await migrateLegacyWorkspaceRules();
    setupRulesWatcher();
    void detectExistingInstance();
  })();
  unwatchControl = watchRulesFile(controlPath(), () => void handleStopControl());
  startInstanceDetection();
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration('jproxy.rulesFile')) {
        void initializeRulePaths().then(() => setupRulesWatcher());
      }
      if (event.affectsConfiguration('jproxy.proxyPort')) void detectExistingInstance();
      syncStatusBar(statusBar);
    }),
    // 编码工具切换主题时实时通知面板，auto 模式无需刷新即可跟随
    vscode.window.onDidChangeActiveColorTheme(() => {
      post({ kind: 'push', type: 'theme', mode: hostThemeMode() });
    })
  );

  const commands: Array<[string, (...args: unknown[]) => Thenable<unknown> | void]> = [
    ['jproxy.startProxy', () => startProxy(statusBar)],
    ['jproxy.stopProxy', () => stopProxy(statusBar)],
    ['jproxy.restartProxy', async () => {
      await stopProxy(statusBar);
      await startProxy(statusBar);
    }],
    ['jproxy.showDashboard', (nav) => showDashboard(context, nav as NavigateRequest | undefined)],
    ['jproxy.openRules', async () => {
      if (!localRulePaths) await initializeRulePaths();
      const file = rulesFile();
      // 只创建空文件，不写入默认模板：模板仅是内存兜底，写盘会制造"假规则"并可能覆盖迁移目标。
      await initializeRules({ rulesFile: file, valuesFile: valuesFile() });
      const document = await vscode.workspace.openTextDocument(file);
      await vscode.window.showTextDocument(document);
    }],
    ['jproxy.installCa', async () => {
      const action = t('vscode.installCaConfirmAction');
      const choice = await vscode.window.showWarningMessage(
        t('vscode.installCaConfirm', { path: defaultCADir() }),
        { modal: true },
        action
      );
      if (choice === action) await showInstallCaHint();
    }],
    ['jproxy.analyzeToAi', async () => {
      try {
        const client = new JProxyApiClient({ port: sharedInfo?.port, token: sharedInfo?.manageToken });
        const { markdown } = await client.analyze({ redact: true });
        await sendToAiChat(markdown);
      } catch (err) {
        void vscode.window.showErrorMessage(`jProxy: ${(err as Error).message}`);
      }
    }],
    ['jproxy.exportHar', async () => {
      const redactLabel = getLocale() === 'zh-CN' ? '脱敏导出（推荐）' : 'Export redacted (recommended)';
      const fullLabel = getLocale() === 'zh-CN' ? '完整导出（含敏感字段）' : 'Export full (includes sensitive fields)';
      const mode = await vscode.window.showQuickPick([redactLabel, fullLabel], {
        title: getLocale() === 'zh-CN' ? '选择 HAR 导出方式' : 'Choose HAR export mode'
      });
      if (!mode) return;
      const target = await vscode.window.showSaveDialog({
        defaultUri: vscode.Uri.file(path.join(os.homedir(), 'Downloads', `jproxy-${Date.now()}.har`)),
        filters: { HAR: ['har'] }
      });
      if (!target) return;
      try {
        const client = new JProxyApiClient({ port: sharedInfo?.port, token: sharedInfo?.manageToken });
        const har = await client.exportHar({ redact: mode === redactLabel });
        await fsp.writeFile(target.fsPath, har, 'utf8');
        void vscode.window.showInformationMessage(
          getLocale() === 'zh-CN' ? `HAR 已导出：${target.fsPath}` : `HAR exported: ${target.fsPath}`
        );
      } catch (err) {
        void vscode.window.showErrorMessage(`jProxy: ${(err as Error).message}`);
      }
    }],
    ['jproxy.copyMcpConfig', async () => {
      const config = JSON.stringify({
        mcpServers: {
          jproxy: {
            command: 'npx',
            args: ['-y', '@fefeding/jproxy', 'mcp']
          }
        }
      }, null, 2);
      await vscode.env.clipboard.writeText(config);
      void vscode.window.showInformationMessage(
        getLocale() === 'zh-CN'
          ? 'MCP 配置已复制，粘贴到 .vscode/mcp.json 或 AI 工具的 mcp.json 即可'
          : 'MCP config copied. Paste into .vscode/mcp.json or your AI tool mcp.json.'
      );
    }]
  ];
  for (const [id, handler] of commands) {
    context.subscriptions.push(vscode.commands.registerCommand(id, handler));
  }
}

export async function deactivate(): Promise<void> {
  unwatchRules?.();
  unwatchControl?.();
  caOutput?.dispose();
  caOutput = undefined;
  stopInstanceDetection();
  stopCapturePolling();
  if (proxy) await closeLocalProxy();
  sharedClient = undefined;
  sharedInfo = undefined;
}
