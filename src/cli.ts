/**
 * jproxy 命令行入口：start / stop / restart / status / ca / proxy / rule / help。
 * 与 whistle 的 w2 命令保持相近的使用心智。
 * @module cli
 */

import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ForwardProxyOptions, ProxyHandle, RequestContext } from './types';
import type { JProxyConfig, StoredRules } from './core/config';
import {
  isProcessAlive,
  loadConfig,
  loadRules,
  initializeRules,
  resolveRulesPaths,
  pidPath,
  readPid,
  removePid,
  atomicWriteFile,
  saveRules,
  watchRulesFile,
  writePid
} from './core/config';
import {
  acquireInstance,
  describeInstanceResolution,
  localInstanceIdentity,
  probePort,
  readInstance,
  releaseInstance,
  requestInstanceStop,
  resolveStartPort,
  isPortInUseError
} from './core/instance';
import type { InstanceInfo } from './core/instance';
import { CaptureStore, isManagementCapture } from './core/capture-store';
import { getVersion } from './core/har';
import { defaultCADir, ensureCA, CertificateManager } from './cert/ca';
import type { CAPaths } from './cert/ca';
import { parseRules, RULE_ID_MARKER, validateRules } from './rules';
import { ForwardProxy } from './proxy/forward';
import { ReverseProxy } from './proxy/reverse';
import { Socks5Server } from './proxy/socks5';
import { ManageServer } from './manage/server';
import { DEFAULT_PROXY_PORT, PRODUCT_NAME } from './core/constants';
import { isManagementAuthority } from './core/util';
import { JProxyApiClient } from './ai/client';
import { runMcpServer } from './ai/mcp';
import { addPluginEntry, loadPlugins, reloadPlugins, removePluginEntry, resolvePluginsDir, scaffoldPlugin } from './plugin/loader';

export { getVersion };

const execFileAsync = promisify(execFile);

interface CliFlags {
  port?: number;
  managePort?: number;
  socksPort?: number;
  h2Port?: number;
  host?: string;
  mitm?: boolean;
  daemon?: boolean;
  open?: boolean;
  caDir?: string;
}

/** 管理端只允许本机访问；兼容 IPv4-mapped IPv6 写法。 */
export function isLoopbackAddress(address?: string): boolean {
  if (!address) return false;
  const normalized = address.toLowerCase().replace(/^::ffff:/, '');
  return normalized === '127.0.0.1' || normalized === '::1' || normalized === 'localhost';
}

/**
 * 判断请求是否属于管理端。
 * 固定路径的 origin-form 请求，以及目标为本机管理站点端口的请求（含 favicon 等资源）交给管理端；
 * 其余绝对 URL 仍是代理请求，避免误拦截代理到相同端口的其他服务。
 */
export function isManageRequest(req: IncomingMessage, managePort?: number): boolean {
  const raw = req.url || '/';
  if (/^https?:\/\//i.test(raw)) {
    if (!managePort) return false;
    try {
      return isManagementAuthority(new URL(raw).host, managePort);
    } catch {
      return false;
    }
  }
  let pathname: string;
  try {
    pathname = new URL(raw, 'http://localhost').pathname;
  } catch {
    return false;
  }
  if (pathname === '/' || pathname === '/index.html' || pathname === '/api' || pathname.startsWith('/api/')) return true;
  // 浏览器直连控制台时，favicon 等静态资源以 origin-form 到达共享端口；
  // 目标若就是本机管理站点，交回管理端，避免代理转发给自己形成回环。
  return !!managePort && isManagementAuthority(req.headers.host, managePort);
}

export function denyManagement(req: IncomingMessage, res: ServerResponse): void {
  // 排空未读请求体并关闭连接，避免 keep-alive 连接上残留字节被当成下一个请求
  req.resume();
  const body = Buffer.from('jProxy management is loopback-only\n');
  res.writeHead(403, {
    'content-type': 'text/plain; charset=utf-8',
    'content-length': String(body.length),
    connection: 'close'
  });
  res.end(body);
}

/** 端口类参数必须是 0-65535 的整数；NaN / 越界不应静默变成随机端口或启动失败 */
function parsePort(value: string | undefined, flag: string): number {
  const port = Number(value);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`invalid --${flag} value ${JSON.stringify(value ?? '')}: expected an integer port 0-65535`);
  }
  return port;
}

export function parseFlags(args: string[]): CliFlags {
  const flags: CliFlags = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!arg.startsWith('--')) continue;
    const [key, inlineValue] = arg.slice(2).split('=', 2);
    switch (key) {
      case 'port':
        flags.port = parsePort(inlineValue ?? args[++i], 'port');
        break;
      case 'manage-port':
        flags.managePort = parsePort(inlineValue ?? args[++i], 'manage-port');
        break;
      case 'socks-port':
        flags.socksPort = parsePort(inlineValue ?? args[++i], 'socks-port');
        break;
      case 'h2-port':
        flags.h2Port = parsePort(inlineValue ?? args[++i], 'h2-port');
        break;
      case 'host':
        flags.host = inlineValue ?? args[++i];
        break;
      case 'ca-dir':
        flags.caDir = inlineValue ?? args[++i];
        break;
      case 'no-mitm':
        flags.mitm = false;
        break;
      case 'daemon':
        flags.daemon = true;
        break;
      case 'open':
        flags.open = true;
        break;
      default:
        break;
    }
  }
  return flags;
}

export function withOverrides(config: JProxyConfig, flags: CliFlags): JProxyConfig {
  return {
    ...config,
    port: flags.port ?? config.port,
    managePort: flags.managePort ?? config.managePort,
    socksPort: flags.socksPort ?? config.socksPort,
    mitm: flags.mitm ?? config.mitm,
    host: flags.host
  };
}

/** 纯函数：把 CLI flags 映射为正向代理配置，便于单测验证 h2c 端口等透传。 */
export function buildForwardProxyOptions(
  config: Pick<JProxyConfig, 'port' | 'mitm' | 'upstreamProxy'>,
  flags: CliFlags,
  rules: string,
  values: Record<string, string>,
  onCapture?: (ctx: RequestContext) => void,
  onLog?: (message: string) => void
): ForwardProxyOptions {
  return {
    port: config.port,
    host: flags.host || '0.0.0.0',
    mitm: config.mitm,
    caDir: flags.caDir || defaultCADir(),
    upstreamProxy: config.upstreamProxy,
    h2Port: flags.h2Port,
    rules,
    values,
    onCapture,
    onLog
  };
}

export function daemonArgs(flags: CliFlags): string[] {
  const args = ['start'];
  if (flags.port !== undefined) args.push('--port', String(flags.port));
  if (flags.managePort !== undefined) args.push('--manage-port', String(flags.managePort));
  if (flags.socksPort !== undefined) args.push('--socks-port', String(flags.socksPort));
  if (flags.h2Port !== undefined) args.push('--h2-port', String(flags.h2Port));
  if (flags.host) args.push('--host', flags.host);
  if (flags.mitm === false) args.push('--no-mitm');
  if (flags.caDir) args.push('--ca-dir', flags.caDir);
  return args;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** 有界等待，供 daemon 启动与 restart 关闭旧实例使用；predicate 为纯回调时可单测。 */
export async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  attempts = 30,
  intervalMs = 100,
  delay: (ms: number) => Promise<void> = sleep
): Promise<boolean> {
  for (let i = 0; i < attempts; i++) {
    if (await predicate()) return true;
    if (i < attempts - 1) await delay(intervalMs);
  }
  return false;
}

export async function waitForPidAlive(
  pid: number | undefined,
  alive: (pid: number) => boolean = isProcessAlive,
  attempts = 20,
  intervalMs = 100,
  delay: (ms: number) => Promise<void> = sleep
): Promise<boolean> {
  if (!pid || pid <= 0) return false;
  return waitUntil(() => alive(pid), attempts, intervalMs, delay);
}

/**
 * 后台启动后等待实例文件与 HTTP 状态接口就绪；进程存活并不代表代理端口已开始服务。
 * readInfo / probe 可注入，便于纯单测覆盖半启动场景。
 */
export async function waitForDaemonReady(
  pid: number,
  readInfo: () => Promise<{ pid: number; port: number } | undefined> = readInstance,
  probe: (port: number) => Promise<{ open: boolean; jproxy: boolean; pid?: number }> = probePort,
  attempts = 30,
  intervalMs = 150,
  delay: (ms: number) => Promise<void> = sleep
): Promise<boolean> {
  return waitUntil(async () => {
    try {
      const info = await readInfo();
      if (!info || info.pid !== pid || !info.port) return false;
      const status = await probe(info.port);
      return status.open && status.jproxy && (!status.pid || status.pid === pid);
    } catch {
      // 实例文件写入过程中可能短暂不可读，继续等待
      return false;
    }
  }, attempts, intervalMs, delay);
}

export type SystemProxyCommand = [string, string[]];

export interface ProxyTarget {
  host: string;
  port: number;
}

/** 解析系统代理目标；`0`/空表示关闭，裸主机名使用默认端口。 */
export function parseProxyTarget(value: string | undefined): ProxyTarget {
  if (!value || value === '0') return { host: '127.0.0.1', port: 0 };
  const cleaned = value.trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '');
  if (!cleaned || cleaned === '0') return { host: '127.0.0.1', port: 0 };
  const separator = cleaned.lastIndexOf(':');
  const host = (separator === -1 ? cleaned : cleaned.slice(0, separator)) || '127.0.0.1';
  const rawPort = separator === -1 ? DEFAULT_PROXY_PORT : Number(cleaned.slice(separator + 1));
  return { host, port: Number.isFinite(rawPort) && rawPort > 0 ? rawPort : DEFAULT_PROXY_PORT };
}

/** 解析 networksetup 输出，自动跳过说明行和禁用服务。 */
export function parseMacNetworkServices(output: string): string[] {
  return output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('An asterisk') && !line.startsWith('*'));
}

/** 优先沿用当前已启用 web proxy 的服务，否则选第一个启用服务，最后回退 Wi-Fi。 */
export function pickMacNetworkService(output: string, webProxyResults: Record<string, string> = {}): string {
  const services = parseMacNetworkServices(output);
  const configured = services.find((service) => /Enabled:\s*Yes/i.test(webProxyResults[service] || ''));
  return configured || services[0] || 'Wi-Fi';
}

export function buildMacProxyProbeCommands(services: string[]): SystemProxyCommand[] {
  return services.map((service) => ['networksetup', ['-getwebproxy', service]]);
}

/** 纯函数：构造各平台系统代理命令，不执行任何系统更改。 */
export function buildSystemProxyCommands(
  platform: NodeJS.Platform,
  host: string,
  port: number,
  options: { service?: string } = {}
): SystemProxyCommand[] {
  if (platform === 'darwin') {
    const service = options.service || 'Wi-Fi';
    if (!port) {
      return [
        ['networksetup', ['-setwebproxystate', service, 'off']],
        ['networksetup', ['-setsecurewebproxystate', service, 'off']]
      ];
    }
    return [
      ['networksetup', ['-setwebproxy', service, host, String(port)]],
      ['networksetup', ['-setsecurewebproxy', service, host, String(port)]],
      ['networksetup', ['-setwebproxystate', service, 'on']],
      ['networksetup', ['-setsecurewebproxystate', service, 'on']]
    ];
  }
  if (platform === 'win32') {
    const key = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';
    if (!port) return [['reg', ['add', key, '/v', 'ProxyEnable', '/t', 'REG_DWORD', '/d', '0', '/f']]];
    return [
      ['reg', ['add', key, '/v', 'ProxyEnable', '/t', 'REG_DWORD', '/d', '1', '/f']],
      ['reg', ['add', key, '/v', 'ProxyServer', '/d', `${host}:${port}`, '/f']]
    ];
  }
  const commands: SystemProxyCommand[] = [
    ['gsettings', ['set', 'org.gnome.system.proxy', 'mode', port ? 'manual' : 'none']]
  ];
  if (port) {
    commands.push(
      ['gsettings', ['set', 'org.gnome.system.proxy.http', 'host', host]],
      ['gsettings', ['set', 'org.gnome.system.proxy.http', 'port', String(port)]],
      ['gsettings', ['set', 'org.gnome.system.proxy.https', 'host', host]],
      ['gsettings', ['set', 'org.gnome.system.proxy.https', 'port', String(port)]]
    );
  }
  return commands;
}

/** gsettings 不可用时给出的环境变量兜底；保留用户已有 no_proxy。 */
export function buildProxyEnvFallback(
  host: string,
  port: number,
  env: NodeJS.ProcessEnv = process.env
): Record<string, string> {
  const proxy = port ? `http://${host}:${port}` : '';
  const noProxy = env.no_proxy || env.NO_PROXY || 'localhost,127.0.0.1,::1';
  return {
    http_proxy: proxy,
    https_proxy: proxy,
    no_proxy: noProxy,
    HTTP_PROXY: proxy,
    HTTPS_PROXY: proxy,
    NO_PROXY: noProxy
  };
}

export function formatProxyEnvFallback(vars: Record<string, string>): string {
  return Object.entries(vars)
    .map(([key, value]) => `export ${key}='${value.replace(/'/g, `'\\''`)}'`)
    .join('\n');
}

function caPaths(dir = defaultCADir()): CAPaths {
  return { dir, key: path.join(dir, 'ca.key.pem'), cert: path.join(dir, 'ca.cert.pem') };
}

export interface TrustStoreCommand {
  command: string;
  args: string[];
  requiresPrivilege: boolean;
}

/** 纯函数：生成显式 CA 安装命令；sudo -n 不交互提示密码，失败时给出手动 hint。 */
export function buildCAInstallCommands(platform: NodeJS.Platform, certPath: string): TrustStoreCommand[] {
  if (platform === 'darwin') {
    return [{
      command: 'sudo',
      args: ['-n', 'security', 'add-trusted-cert', '-d', '-r', 'trustRoot', '-k', '/Library/Keychains/System.keychain', certPath],
      requiresPrivilege: true
    }];
  }
  if (platform === 'win32') {
    return [{ command: 'certutil', args: ['-addstore', '-f', 'ROOT', certPath], requiresPrivilege: true }];
  }
  if (platform === 'linux') {
    return [
      {
        command: 'sudo',
        args: ['-n', 'cp', certPath, '/usr/local/share/ca-certificates/jproxy.crt'],
        requiresPrivilege: true
      },
      { command: 'sudo', args: ['-n', 'update-ca-certificates'], requiresPrivilege: true }
    ];
  }
  throw new Error(`ca install is not supported on platform: ${platform}. Use "jproxy ca hint" for manual steps.`);
}

export interface RuleMutation {
  raw: string;
  changed: number;
}

function ruleTargetLines(raw: string, selector: string): number[] {
  const set = parseRules(raw, 'default');
  const exactId = set.rules.find((rule) => rule.id === selector);
  const matches = exactId ? [exactId] : set.rules.filter((rule) => rule.pattern === selector || rule.raw === selector);
  return matches.map((rule) => rule.line - 1);
}

export function addRule(raw: string, text: string): string {
  const line = text.trim();
  if (!line) throw new Error('rule text must not be empty');
  if (!raw) return `${line}\n`;
  return `${raw.replace(/\s*$/, '')}\n${line}\n`;
}

export function setRuleEnabled(raw: string, selector: string, enabled: boolean): RuleMutation {
  const lines = raw.split(/\r?\n/);
  const targets = ruleTargetLines(raw, selector);
  for (const index of targets) {
    const original = lines[index];
    if (original === undefined) continue;
    const indent = original.match(/^\s*/)?.[0] || '';
    let body = original.trimStart();
    body = enabled ? body.replace(/^!\s*/, '') : (body.startsWith('!') ? body : `!${body}`);
    lines[index] = `${indent}${body}`;
  }
  return { raw: lines.join('\n'), changed: targets.length };
}

/**
 * 为尚无 id 标记的规则补上 `# @jproxy-id: ...`，使后续删除其他规则时 id 不再位移。
 * 已有标记（包括指向其他规则的旧标记）会被替换为当前解析出的 id。
 */
export function ensureRuleIds(raw: string, source = 'default'): string {
  const rules = parseRules(raw, source).rules;
  const lines = raw.split(/\r?\n/);
  const ruleLines = new Set(rules.map((rule) => rule.line - 1));
  const existingMarkers = new Set<number>();
  for (const line of ruleLines) {
    if (RULE_ID_MARKER.test(lines[line - 1] || '')) existingMarkers.add(line - 1);
  }
  const output: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    // 紧邻规则的旧标记统一在规则行前重新写入，避免重复
    if (existingMarkers.has(i)) continue;
    if (ruleLines.has(i)) {
      const rule = rules.find((candidate) => candidate.line - 1 === i)!;
      output.push(`# @jproxy-id: ${rule.id}`);
    }
    output.push(lines[i]);
  }
  return output.join('\n');
}

export function deleteRules(raw: string, selector: string): RuleMutation {
  // 先固化 id：删除行会让后续规则的行号/序号前移，没有标记时 id 会集体改变
  const stable = ensureRuleIds(raw);
  const targets = new Set(ruleTargetLines(stable, selector));
  const lines = stable.split(/\r?\n/).filter((_line, index) => !targets.has(index));
  return { raw: lines.join('\n'), changed: targets.size };
}

export function formatRuleList(raw: string): string {
  const rules = parseRules(raw, 'default').rules;
  if (!rules.length) return '# no rules';
  return rules
    .map((rule) => {
      const operators = rule.operators.map((operator) => operator.name).join(' ');
      return `${rule.id}\t[${rule.enabled ? 'on' : 'off'}]\t${rule.pattern}${operators ? `\t${operators}` : ''}`;
    })
    .join('\n');
}

function assertRulesValid(raw: string, values: Record<string, string> = {}): void {
  const validation = validateRules(raw, [], Object.keys(values));
  const firstError = validation.issues.find((issue) => issue.severity === 'error');
  if (firstError) {
    throw new Error(`规则校验失败（第 ${firstError.line} 行）：${firstError.message}；未保存。`);
  }
}

/** 在默认浏览器打开控制台页面；无桌面环境时静默忽略（URL 已打印）。 */
function openConsolePage(url: string): void {
  const command = process.platform === 'win32' ? 'cmd' : process.platform === 'darwin' ? 'open' : 'xdg-open';
  const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url];
  try {
    const child = spawn(command, args, { detached: true, stdio: 'ignore' });
    child.once('error', () => undefined);
    child.unref();
  } catch {
    /* 无桌面环境时忽略 */
  }
}

/** 附着已有实例时保持进程存活，便于 npm run dev 的 watch 模式继续监听文件变更。 */
function waitForStopSignal(): Promise<void> {
  return new Promise((resolve) => {
    // Windows 下无 TTY 时仅注册 SIGINT 监听器不足以让事件循环保活，额外加一个轻量定时器。
    const timer = setInterval(() => undefined, 1000);
    const done = () => {
      clearInterval(timer);
      process.off('SIGINT', done);
      process.off('SIGTERM', done);
      resolve();
    };
    process.once('SIGINT', done);
    process.once('SIGTERM', done);
  });
}

async function start(flags: CliFlags): Promise<void> {
  const config = withOverrides(await loadConfig(), flags);
  let scanPort = config.port;
  for (;;) {
    const resolution = await resolveStartPort(scanPort);
    if (resolution.existing) {
      await reuseExistingInstance(resolution.existing, flags);
      return;
    }
    const port = resolution.port;
    try {
      const reused = await startOnPort(flags, config, port);
      if (reused) await reuseExistingInstance(reused, flags);
      return;
    } catch (err) {
      // 端口在探测与监听之间被抢占：重新探测该端口，若是另一个 jProxy 实例则复用，否则继续后移。
      if (!isPortInUseError(err) || port === 0 || port >= 65535) throw err;
      const next = await resolveStartPort(port);
      if (next.existing) {
        await reuseExistingInstance(next.existing, flags);
        return;
      }
      scanPort = next.port > port ? next.port : port + 1;
    }
  }
}

async function reuseExistingInstance(info: InstanceInfo, flags: CliFlags): Promise<void> {
  const url = `http://127.0.0.1:${info.port}/`;
  console.log(`${PRODUCT_NAME} already running: ${describeInstanceResolution({ kind: 'self', info, status: { open: true, jproxy: true } })}`);
  console.log(`${PRODUCT_NAME} console: ${url}`);
  if (flags.open) openConsolePage(url);
  if (!flags.daemon) {
    console.log(`${PRODUCT_NAME} attached (Ctrl+C to exit; the running instance is untouched)`);
    await waitForStopSignal();
  }
}

/** 返回已存在的实例信息表示并发启动下被复用；返回 undefined 表示本进程成功启动。 */
async function startOnPort(flags: CliFlags, config: JProxyConfig, port: number): Promise<InstanceInfo | undefined> {
  if (flags.daemon) {
    if (!process.argv[1]) throw new Error('cannot locate CLI entry for daemon mode');
    const child = spawn(process.execPath, [process.argv[1], ...daemonArgs(flags)], {
      detached: true,
      stdio: 'ignore'
    });
    child.unref();
    const pid = child.pid;
    const alive = await waitForPidAlive(pid);
    if (!alive || !pid) {
      throw new Error(`${PRODUCT_NAME} failed to start in background: process ${pid || 'unknown'} exited immediately`);
    }
    const ready = await waitForDaemonReady(pid);
    if (!ready) {
      throw new Error(
        `${PRODUCT_NAME} process ${pid} started but its proxy port did not become ready; run "${PRODUCT_NAME} status" to inspect`
      );
    }
    console.log(`${PRODUCT_NAME} started in background, pid=${pid}`);
    const daemonInfo = await readInstance();
    if (flags.open) openConsolePage(`http://127.0.0.1:${daemonInfo?.port || config.port}/`);
    return;
  }
  if (flags.managePort !== undefined && flags.managePort !== port) {
    console.log(
      `${PRODUCT_NAME} note: proxy and console share one port; --manage-port ${flags.managePort} is ignored`
    );
  }
  const pluginReport = await loadPlugins();
  for (const error of pluginReport.report.errors) {
    console.log(`[${PRODUCT_NAME}] plugin load failed: ${error.source}: ${error.message}`);
  }
  // 首次启动创建空规则文件与 values，但不写默认模板；已有文件一律只读保留。
  const paths = await resolveRulesPaths({ rulesFile: config.rulesFile, valuesFile: config.valuesFile });
  await initializeRules(paths);
  const stored = await loadRules(paths);
  const captures = new CaptureStore();
  let capturePort = port;
  const recordCapture = (ctx: RequestContext): void => {
    // 管理站点自身流量（如 favicon）不再进入抓包列表
    if (isManagementCapture(ctx, capturePort)) return;
    captures.push(ctx);
  };
  const log = (message: string) => console.log(`[${PRODUCT_NAME}] ${message}`);
  const manageToken = crypto.randomBytes(16).toString('hex');

  const proxy = new ForwardProxy(
    buildForwardProxyOptions({ ...config, port }, flags, stored.raw, stored.values, recordCapture, log)
  );
  await proxy.init();

  const manageServer: ManageServer = new ManageServer({
    port,
    host: '127.0.0.1',
    caDir: flags.caDir || defaultCADir(),
    requireToken: true,
    manageToken,
    engine: proxy.engine,
    captures,
    onRulesChanged: (raw, values) => saveRules(raw, values, paths),
    getStatus: (): Record<string, unknown> => ({
      port: proxy.listeningPort,
      managePort: manageServer.listeningPort,
      sharedPort: true,
      h2Port: proxy.h2ListeningPort,
      pid: process.pid,
      rulesFile: paths.rulesFile,
      ...localInstanceIdentity('cli', { app: `${PRODUCT_NAME} CLI (${os.hostname()})` })
    }),
    actions: {
      setSystemProxy: async (address) => {
        await systemProxy(address || '0', true);
      },
      setMitm: async (enabled) => {
        await proxy.setMitm(enabled);
      },
      getMitm: () => proxy.isMitmEnabled
    }
  });

  const sharedServer = http.createServer();
  const sharedSockets = proxy.attach(sharedServer, (req, res) => {
    if (!isLoopbackAddress(req.socket.remoteAddress)) return denyManagement(req, res);
    void manageServer.handle(req, res);
  }, (req) => isManageRequest(req, capturePort));
  try {
    await new Promise<void>((resolve, reject) => {
      sharedServer.once('error', reject);
      sharedServer.listen(port, flags.host || '0.0.0.0', resolve);
    });
  } catch (err) {
    await proxy.close().catch(() => undefined);
    throw err;
  }
  const address = sharedServer.address();
  const sharedPort = typeof address === 'object' && address ? address.port : port;
  capturePort = sharedPort;
  proxy.setListeningPort(sharedPort);
  manageServer.setListeningPort(sharedPort);
  // 共享 listener 模式不会走 ForwardProxy.listen()，需单独启动可选 h2c 监听
  await proxy.listenH2c(flags.host || '0.0.0.0');

  const handles: ProxyHandle[] = [manageServer];
  if (config.reverse?.length) {
    const reverse = await new ReverseProxy({
      port: 0,
      host: flags.host || '0.0.0.0',
      routes: config.reverse,
      rules: stored.raw,
      values: stored.values,
      onCapture: recordCapture,
      onLog: log
    }).listen();
    handles.push(reverse);
    log(`reverse proxy listening on ${reverse.listeningPort}`);
  }
  if (config.socksPort) {
    const socks = await new Socks5Server({ port: config.socksPort, host: flags.host || '0.0.0.0', onLog: log }).listen();
    handles.push(socks);
    log(`socks5 listening on ${socks.listeningPort}`);
  }

  const instance = await acquireInstance({
    pid: process.pid,
    port: sharedPort,
    startedAt: Date.now(),
    rulesFile: paths.rulesFile,
    manageToken,
    ...localInstanceIdentity('cli', { app: `${PRODUCT_NAME} CLI (${os.hostname()})` })
  });
  if (instance.pid !== process.pid) {
    for (const socket of sharedSockets) socket.destroy();
    await new Promise<void>((resolve) => sharedServer.close(() => resolve()));
    await proxy.close().catch(() => undefined);
    return instance;
  }
  if (sharedPort !== config.port) {
    console.log(`${PRODUCT_NAME} port ${config.port} is occupied; using ${sharedPort} instead`);
  }
  await writePid(process.pid);
  const unwatchRules = watchRulesFile([paths.rulesFile, paths.valuesFile], () => {
    void loadRules(paths)
      .then((stored) => proxy.engine.setRules(stored.raw, stored.values))
      .catch((err) => log(`规则文件重新加载失败：${(err as Error).message}`));
  });
  console.log(`${PRODUCT_NAME} listening on ${flags.host || '0.0.0.0'}:${proxy.listeningPort} (proxy + console)`);
  console.log(`${PRODUCT_NAME} console: http://127.0.0.1:${proxy.listeningPort}/`);
  if (flags.open) openConsolePage(`http://127.0.0.1:${proxy.listeningPort}/`);
  if (proxy.h2ListeningPort) {
    console.log(`${PRODUCT_NAME} h2c listener: ${flags.host || '0.0.0.0'}:${proxy.h2ListeningPort} (HTTP/2 prior knowledge)`);
  }
  console.log(`pid file: ${pidPath()}`);

  const shutdown = async () => {
    unwatchRules();
    await releaseInstance(process.pid);
    await removePid();
    for (const socket of sharedSockets) socket.destroy();
    await Promise.all([
      new Promise<void>((resolve) => sharedServer.close(() => resolve())),
      ...handles.map((handle) => handle.close().catch(() => undefined)),
      proxy.close().catch(() => undefined)
    ]);
    process.exit(0);
  };
  process.once('SIGINT', () => void shutdown());
  process.once('SIGTERM', () => void shutdown());
  return undefined;
}

async function stop(): Promise<void> {
  const info = await readInstance();
  const pid = info?.pid ?? readPid();
  if (!pid || !isProcessAlive(pid)) {
    await releaseInstance(pid || 0);
    await removePid();
    console.log(`${PRODUCT_NAME} is not running`);
    return;
  }
  if (info?.owner === 'vscode') {
    // 与扩展的 stopProxy 对称：写停止控制文件让拥有方自行关闭，避免跨进程误杀宿主。
    await requestInstanceStop(info, process.pid);
    console.log(`${PRODUCT_NAME} stop requested from the editor extension that owns the instance (pid=${pid}).`);
    return;
  }
  process.kill(pid, 'SIGTERM');
  await releaseInstance(pid);
  await removePid();
  console.log(`${PRODUCT_NAME} stopped (pid=${pid})`);
}

async function waitForOldInstanceStopped(pid: number, port: number, startedAt?: number): Promise<boolean> {
  const sameInstance = async (): Promise<boolean> => {
    const current = await readInstance(port);
    return !!current && current.pid === pid && current.port === port &&
      (startedAt === undefined || current.startedAt === startedAt);
  };
  return waitUntil(async () => !(await sameInstance()) && !(await probePort(port)).open, 30, 150);
}

async function restart(flags: CliFlags): Promise<void> {
  const info = await readInstance();
  const config = await loadConfig();
  const pid = info?.pid ?? readPid();
  const port = info?.port ?? config.port;
  await stop();
  if (pid) {
    const stopped = info?.owner === 'vscode'
      ? await waitForOldInstanceStopped(pid, port, info?.startedAt)
      : await waitUntil(async () => !isProcessAlive(pid) && !(await probePort(port)).open, 30, 150);
    if (!stopped) {
      throw new Error(
        `${PRODUCT_NAME} old instance (pid=${pid}, port=${port}) did not stop within the wait window; start aborted.`
      );
    }
  }
  return start(flags);
}

async function status(): Promise<void> {
  const info = await readInstance();
  const pid = info?.pid ?? readPid();
  if (!pid || !isProcessAlive(pid)) {
    console.log(`${PRODUCT_NAME} is not running`);
    return;
  }
  const port = info?.port || (await loadConfig()).port;
  console.log(`${PRODUCT_NAME} is running (pid=${pid}, owner=${info?.owner || 'legacy'})`);
  console.log(`proxy + console port: ${port}`);
  console.log(`console: http://127.0.0.1:${port}/`);
}

async function caCommand(): Promise<void> {
  const paths = await ensureCA(defaultCADir());
  console.log('CA generated (or already exists).');
  console.log(CertificateManager.installHint(paths));
}

async function caStatus(args: string[]): Promise<void> {
  const flags = parseFlags(args);
  const paths = caPaths(flags.caDir || defaultCADir());
  console.log(`CA dir:      ${paths.dir} (${fs.existsSync(paths.dir) ? 'exists' : 'missing'})`);
  console.log(`CA key:      ${paths.key} (${fs.existsSync(paths.key) ? 'exists' : 'missing'})`);
  console.log(`CA cert:     ${paths.cert} (${fs.existsSync(paths.cert) ? 'exists' : 'missing'})`);
}

async function caHint(args: string[]): Promise<void> {
  const flags = parseFlags(args);
  console.log(CertificateManager.installHint(caPaths(flags.caDir || defaultCADir())));
}

async function caInstall(args: string[]): Promise<void> {
  const flags = parseFlags(args);
  const paths = await ensureCA(flags.caDir || defaultCADir());
  for (const entry of buildCAInstallCommands(os.platform(), paths.cert)) {
    const command = [entry.command, ...entry.args].join(' ');
    console.log(`${PRODUCT_NAME} running: ${command}`);
    if (entry.requiresPrivilege) {
      console.log(`${PRODUCT_NAME} note: administrator privileges may be required; no password prompt is automated.`);
    }
    try {
      await execFileAsync(entry.command, entry.args);
    } catch (err) {
      throw new Error(`CA install command failed (${command}): ${(err as Error).message}. Use "jproxy ca hint" to install manually.`);
    }
  }
  console.log(`${PRODUCT_NAME} CA install command completed. Verify trust in the OS/browser settings.`);
}

async function caSubcommand(args: string[]): Promise<void> {
  const [action, ...rest] = args;
  switch (action) {
    case undefined:
      return caCommand();
    case 'status':
      return caStatus(rest);
    case 'hint':
      return caHint(rest);
    case 'install':
      return caInstall(rest);
    default:
      throw new Error(`unknown ca subcommand: ${action}. Use status, hint, or install.`);
  }
}

async function detectMacNetworkService(): Promise<string> {
  let listOutput = '';
  try {
    listOutput = (await execFileAsync('networksetup', ['-listallnetworkservices'])).stdout;
  } catch {
    // 探测失败时回退到 Wi-Fi，由 buildSystemProxyCommands 生成命令。
  }
  const services = parseMacNetworkServices(listOutput);
  const probes = await Promise.all(
    buildMacProxyProbeCommands(services).map(async ([cmd, args]) => {
      try {
        return { service: args[1], output: (await execFileAsync(cmd, args)).stdout };
      } catch {
        return { service: args[1], output: '' };
      }
    })
  );
  return pickMacNetworkService(listOutput, Object.fromEntries(probes.map((probe) => [probe.service, probe.output])));
}

async function systemProxy(value: string | undefined, quiet = false): Promise<void> {
  const platform = os.platform();
  const { host, port } = parseProxyTarget(value);
  const requested = port ? `${host}:${port}` : 'off';
  const service = platform === 'darwin' ? await detectMacNetworkService() : undefined;
  const commands = buildSystemProxyCommands(platform, host, port, { service });
  let usedEnvFallback = false;

  for (const [cmd, args] of commands) {
    try {
      await execFileAsync(cmd, args);
    } catch (err) {
      if (platform === 'linux' && cmd === 'gsettings') {
        usedEnvFallback = true;
        // mode 可能已被前一条命令改成 manual：尽力回滚，避免留下半开的系统设置
        try {
          await execFileAsync('gsettings', ['set', 'org.gnome.system.proxy', 'mode', 'none']);
        } catch {
          /* 回滚失败时至少在提示中说明系统设置可能不完整 */
        }
        break;
      }
      throw new Error(`${cmd} failed: ${(err as Error).message}. 请手动设置系统代理为 ${requested}`);
    }
  }

  if (usedEnvFallback) {
    const vars = buildProxyEnvFallback(host, port, process.env);
    Object.assign(process.env, vars);
    console.warn(
      `${PRODUCT_NAME}: gsettings unavailable; proxy ${requested} applied to this process only via env vars. ` +
        '系统代理设置可能未完全更新，请手动检查。'
    );
    console.warn(formatProxyEnvFallback(vars));
    return;
  }
  if (quiet) return;
  console.log(port ? `system proxy set to ${host}:${port}` : 'system proxy disabled');
}

async function ruleEdit(stored: StoredRules): Promise<void> {
  const editor = (process.env.VISUAL || process.env.EDITOR || '').trim();
  if (!editor) throw new Error('rule edit requires $EDITOR or $VISUAL');
  const [command, ...editorArgs] = editor.split(/\s+/);
  const tmp = path.join(os.tmpdir(), `jproxy-rules-${process.pid}-${Date.now()}.txt`);
  await atomicWriteFile(tmp, stored.raw);
  try {
    // 不走 shell：避免 $EDITOR 中的元字符被解释执行。
    await new Promise<void>((resolve, reject) => {
      const child = spawn(command, [...editorArgs, tmp], { stdio: 'inherit' });
      child.once('error', reject);
      child.once('exit', (code, signal) => {
        if (code === 0) resolve();
        else reject(new Error(`${command} exited with ${signal || code}`));
      });
    });
    const raw = await fsp.readFile(tmp, 'utf8');
    assertRulesValid(raw, stored.values);
    await saveRules(raw, stored.values);
    console.log('rules updated');
  } finally {
    await fsp.unlink(tmp).catch(() => undefined);
  }
}

async function ruleCommand(args: string[]): Promise<void> {
  const [action, ...subArgs] = args;
  const actions = ['list', 'add', 'enable', 'disable', 'delete', 'edit'];
  if (action && !action.startsWith('--') && !actions.includes(action)) {
    throw new Error(`unknown rule subcommand: ${action}. Use list, add, enable, disable, delete, or edit.`);
  }
  const selector = subArgs.join(' ').trim();
  if (['add', 'enable', 'disable', 'delete'].includes(action || '') && !selector) {
    throw new Error(`rule ${action} requires ${action === 'add' ? 'text' : 'an id or pattern'}`);
  }

  const config = await loadConfig();
  if (args.includes('--path')) {
    console.log(config.rulesFile);
    return;
  }
  if (!action || action.startsWith('--')) {
    const stored = await loadRules();
    console.log(`# ${config.rulesFile}\n${stored.raw}`);
    console.log(`# values: ${config.valuesFile}`);
    return;
  }

  const stored = await loadRules();
  switch (action) {
    case 'list':
      console.log(formatRuleList(stored.raw));
      return;
    case 'add': {
      const raw = addRule(stored.raw, selector);
      assertRulesValid(raw, stored.values);
      await saveRules(raw, stored.values);
      console.log('rule added');
      return;
    }
    case 'enable':
    case 'disable': {
      const result = setRuleEnabled(stored.raw, selector, action === 'enable');
      if (!result.changed) throw new Error(`no rule matched: ${selector}`);
      assertRulesValid(result.raw, stored.values);
      await saveRules(result.raw, stored.values);
      console.log(`rule ${action === 'enable' ? 'enabled' : 'disabled'}: ${result.changed}`);
      return;
    }
    case 'delete': {
      const result = deleteRules(stored.raw, selector);
      if (!result.changed) throw new Error(`no rule matched: ${selector}`);
      assertRulesValid(result.raw, stored.values);
      await saveRules(result.raw, stored.values);
      console.log(`rule deleted: ${result.changed}`);
      return;
    }
    case 'edit':
      return ruleEdit(stored);
    default:
      throw new Error(`unknown rule subcommand: ${action}`);
  }
}

/** 插件管理：安装、脚手架、列表、诊断与热重载 */
async function pluginCommand(args: string[]): Promise<void> {
  const [action, ...subArgs] = args;
  const actions = ['list', 'init', 'add', 'remove', 'path', 'doctor', 'reload'];
  if (!action || action.startsWith('--') || !actions.includes(action)) {
    console.log(`usage: jproxy plugin <${actions.join('|')}> [args]`);
    console.log('  init <name> [--force]     在插件目录生成 .cjs 插件骨架');
    console.log('  add <file|dir|npm> [--install]  添加到 config.json 的 plugins（npm 包可加 --install 自动安装）');
    console.log('  remove <name|spec>        从 config.json 的 plugins 移除');
    console.log('  list | doctor | path      查看已加载插件 / 诊断加载错误 / 打印插件目录');
    console.log('  reload                    通知运行中的实例重新加载插件');
    if (action && !action.startsWith('--')) {
      throw new Error(`unknown plugin subcommand: ${action}`);
    }
    return;
  }

  if (action === 'path') {
    console.log(await resolvePluginsDir());
    return;
  }
  if (action === 'init') {
    const name = subArgs.find((arg) => !arg.startsWith('--'));
    if (!name) throw new Error('plugin init requires a name, e.g. jproxy plugin init my-plugin');
    const file = await scaffoldPlugin(name, undefined, subArgs.includes('--force'));
    console.log(`created: ${file}`);
    console.log('run "jproxy plugin reload" or restart jproxy to activate it');
    return;
  }
  if (action === 'add') {
    const spec = subArgs.find((arg) => !arg.startsWith('--'));
    if (!spec) throw new Error('plugin add requires a file path, directory or npm package name');
    const dir = await resolvePluginsDir();
    const pathLike = path.isAbsolute(spec) || spec.startsWith('.') || spec.includes('/') || spec.includes('\\');
    if (subArgs.includes('--install')) {
      if (pathLike) throw new Error('--install is only for npm package names');
      await fsp.mkdir(dir, { recursive: true });
      console.log(`installing ${spec} into ${dir} ...`);
      await execFileAsync('npm', ['install', '--prefix', dir, spec]);
    }
    const entries = await addPluginEntry(spec);
    console.log(`configured plugins: ${entries.join(', ')}`);
    console.log('run "jproxy plugin reload" or restart jproxy to activate it');
    return;
  }
  if (action === 'remove') {
    const spec = subArgs.find((arg) => !arg.startsWith('--'));
    if (!spec) throw new Error('plugin remove requires a name or configured spec');
    const entries = await removePluginEntry(spec);
    console.log(entries.length ? `configured plugins: ${entries.join(', ')}` : 'configured plugins: (auto-discover)');
    return;
  }
  if (action === 'reload') {
    const result = await new JProxyApiClient().reloadPlugins();
    const plugins = Array.isArray(result.plugins) ? result.plugins : [];
    const errors = Array.isArray(result.errors) ? result.errors : [];
    console.log(`loaded plugins: ${plugins.length}`);
    for (const item of plugins) console.log(`  - ${String((item as { name?: string }).name || 'unknown')}`);
    for (const error of errors) console.log(`  ! ${String((error as { source?: string }).source || 'unknown')}: ${String((error as { message?: string }).message || '')}`);
    return;
  }

  const { report, plugins } = await loadPlugins();
  console.log(`plugins dir: ${report.dir}`);
  console.log(`mode: ${report.auto ? 'auto-discover' : `configured (${report.configured.join(', ') || 'none'})`}`);
  console.log(`loaded plugins: ${plugins.length}`);
  for (const plugin of plugins) {
    const parts = [
      plugin.operators.length ? plugin.operators.map((name) => `${name}://`).join(' ') : '',
      plugin.scripts.length ? plugin.scripts.map((name) => `script://${name}`).join(' ') : ''
    ].filter(Boolean);
    console.log(`  - ${plugin.name}${plugin.version ? `@${plugin.version}` : ''} (${plugin.source || 'api'})${parts.length ? `: ${parts.join(' | ')}` : ''}`);
  }
  if (report.errors.length) {
    console.log(`errors (${report.errors.length}):`);
    for (const error of report.errors) console.log(`  ! ${error.source}: ${error.message}`);
  }
  if (action === 'doctor') {
    console.log(report.errors.length ? 'doctor: plugin issues found' : 'doctor: all plugins OK');
  }
}

export function optionValue(args: string[], name: string): string | undefined {
  const prefix = `${name}=`;
  const inline = args.find((arg) => arg.startsWith(prefix));
  if (inline) return inline.slice(prefix.length);
  const index = args.indexOf(name);
  return index >= 0 && args[index + 1] && !args[index + 1].startsWith('--') ? args[index + 1] : undefined;
}

export function hasFlag(args: string[], name: string): boolean {
  return args.includes(name) || args.includes(`${name}=true`);
}

/** 从运行中的实例读取抓包摘要（无需源码或手工管理 API） */
async function capturesCommand(args: string[]): Promise<void> {
  const limit = Number(optionValue(args, '--limit') || 50);
  const { total, items } = await new JProxyApiClient().getCaptures({
    q: optionValue(args, '--q'),
    rule: optionValue(args, '--rule'),
    limit: Number.isFinite(limit) && limit > 0 ? Math.min(500, limit) : 50
  });
  if (hasFlag(args, '--json')) {
    console.log(JSON.stringify({ total, items }, null, 2));
    return;
  }
  console.log(`共 ${total} 条抓包，显示 ${items.length} 条：`);
  for (const item of items) {
    console.log(
      `${(item.method || '').padEnd(7)} ${String(item.statusCode || '').padEnd(4)} ` +
      `${String(item.timing?.duration || 0).padStart(6)}ms  ${item.host || ''}${item.path || ''}`
    );
  }
}

/** 聚合分析当前抓包，输出 Markdown 或 JSON 供用户/AI 直接消费 */
async function analyzeCommand(args: string[]): Promise<void> {
  const limit = Number(optionValue(args, '--limit') || 500);
  const topN = Number(optionValue(args, '--top') || 10);
  const { analysis, markdown } = await new JProxyApiClient().analyze({
    q: optionValue(args, '--q'),
    rule: optionValue(args, '--rule'),
    limit: Number.isFinite(limit) && limit > 0 ? Math.min(500, limit) : 500,
    topN: Number.isFinite(topN) && topN > 0 ? topN : 10,
    redact: !hasFlag(args, '--no-redact')
  });
  console.log(optionValue(args, '--format') === 'json' ? JSON.stringify(analysis, null, 2) : markdown);
}

/** 导出 HAR；--redact 开启敏感字段脱敏 */
async function exportCommand(args: string[]): Promise<void> {
  const ids = optionValue(args, '--ids')?.split(',').filter(Boolean);
  const redact = hasFlag(args, '--redact');
  const har = await new JProxyApiClient().exportHar({
    q: optionValue(args, '--q'),
    rule: optionValue(args, '--rule'),
    ids,
    redact
  });
  const output = optionValue(args, '--out')
    || path.join(process.cwd(), `jproxy-${new Date().toISOString().replace(/[:.]/g, '-')}.har`);
  await fsp.writeFile(output, har, 'utf8');
  const entries = (JSON.parse(har) as { log?: { entries?: unknown[] } }).log?.entries?.length || 0;
  console.log(`已导出 ${entries} 条请求到 ${output}${redact ? '（已脱敏）' : ''}`);
}

function help(): void {
  console.log(`${PRODUCT_NAME} - rule-driven network debugger

Usage:
  jproxy --version | -v             打印版本
  jproxy start [--port 9981] [--socks-port 1080] [--h2-port 9090] [--no-mitm] [--daemon] [--open]
    # 代理与控制台共用 --port；--manage-port 仅兼容旧配置，已忽略
    # 已有实例（如 VS Code 扩展启动）时直接附着其控制台与抓包；--open 打开浏览器页面
    # --h2-port 开启独立 h2c 明文监听（0 由系统分配）；未指定则不监听
  jproxy stop
  jproxy restart
  jproxy status
  jproxy ca                         生成 HTTPS 根证书（不自动安装）
  jproxy ca status                  查看 CA 路径与存在状态
  jproxy ca hint                    打印各平台手动信任说明
  jproxy ca install                 显式安装到系统信任库（可能要求管理员权限）
  jproxy proxy [host:port|0]        设置/关闭系统代理（0 为关闭）
  jproxy rule [--path]              查看当前规则（--path 仅输出规则文件路径）
  jproxy rule list                  列出规则 id / 状态 / 匹配模式
  jproxy rule add <text>            追加一条规则
  jproxy rule enable|disable <id-or-pattern>
  jproxy rule delete <id-or-pattern>
  jproxy rule edit                  使用 $EDITOR / $VISUAL 编辑规则并校验
  jproxy plugin init <name>         生成插件骨架（~/.jproxy/plugins/<name>.cjs）
  jproxy plugin add <spec> [--install]  配置/安装插件，reload 或重启后生效
  jproxy plugin remove <name>       移除已配置的插件
  jproxy plugin list | doctor | path | reload
                                    查看插件、诊断错误、打印目录或热重载
  jproxy captures [--q ...] [--rule ...] [--limit 50] [--json]
                                    查看运行中实例的抓包摘要
  jproxy analyze [--format markdown|json] [--q ...] [--no-redact]
                                    聚合分析抓包（默认脱敏，适合交给 AI）
  jproxy export [--out file.har] [--q ...] [--ids id1,id2] [--redact]
                                    导出 HAR（--redact 脱敏 Cookie/Token 等）
  jproxy mcp                        以 stdio 启动 MCP server，供 AI 助手直接调用
  jproxy help
`);
}

/** CLI 主入口，返回 Promise 便于测试 */
export async function runCLI(argv: string[]): Promise<void> {
  const [command, ...rest] = argv;
  const flags = parseFlags(rest);
  switch (command) {
    case '--version':
    case '-v':
      console.log(getVersion());
      return;
    case 'start':
      return start(flags);
    case 'stop':
      return stop();
    case 'restart':
      return restart(flags);
    case 'status':
      return status();
    case 'ca':
      return caSubcommand(rest);
    case 'proxy':
      return systemProxy(rest.find((arg) => !arg.startsWith('--')));
    case 'rule':
      return ruleCommand(rest);
    case 'plugin':
      return pluginCommand(rest);
    case 'captures':
      return capturesCommand(rest);
    case 'analyze':
      return analyzeCommand(rest);
    case 'export':
      return exportCommand(rest);
    case 'mcp':
      return runMcpServer();
    case 'help':
    case undefined:
      return help();
    default:
      throw new Error(`unknown command: ${command}. Run "jproxy help" for usage.`);
  }
}
