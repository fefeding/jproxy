/**
 * jproxy 命令行入口：start / stop / restart / status / ca / proxy / rule / help。
 * 与 whistle 的 w2 命令保持相近的使用心智。
 * @module cli
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import os from 'node:os';
import http from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ProxyHandle, RequestContext } from './types';
import type { JProxyConfig } from './core/config';
import {
  isProcessAlive,
  loadConfig,
  loadRules,
  pidPath,
  readPid,
  removePid,
  saveRules,
  watchRulesFile,
  writePid
} from './core/config';
import {
  acquireInstance,
  describeInstanceResolution,
  localInstanceIdentity,
  readInstance,
  releaseInstance,
  requestInstanceStop,
  resolveInstance
} from './core/instance';
import { CaptureStore, isManagementCapture } from './core/capture-store';
import { defaultCADir, ensureCA, CertificateManager } from './cert/ca';
import { ForwardProxy } from './proxy/forward';
import { ReverseProxy } from './proxy/reverse';
import { Socks5Server } from './proxy/socks5';
import { ManageServer } from './manage/server';
import { DEFAULT_PROXY_PORT, PRODUCT_NAME } from './core/constants';
import { isManagementAuthority } from './core/util';

const execFileAsync = promisify(execFile);

interface CliFlags {
  port?: number;
  managePort?: number;
  socksPort?: number;
  host?: string;
  mitm?: boolean;
  daemon?: boolean;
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

function denyManagement(req: IncomingMessage, res: ServerResponse): void {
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

function parseFlags(args: string[]): CliFlags {
  const flags: CliFlags = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!arg.startsWith('--')) continue;
    const [key, inlineValue] = arg.slice(2).split('=', 2);
    switch (key) {
      case 'port':
        flags.port = Number(inlineValue ?? args[++i]);
        break;
      case 'manage-port':
        flags.managePort = Number(inlineValue ?? args[++i]);
        break;
      case 'socks-port':
        flags.socksPort = Number(inlineValue ?? args[++i]);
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
      default:
        break;
    }
  }
  return flags;
}

function withOverrides(config: JProxyConfig, flags: CliFlags): JProxyConfig {
  return {
    ...config,
    port: flags.port ?? config.port,
    managePort: flags.managePort ?? config.managePort,
    socksPort: flags.socksPort ?? config.socksPort,
    mitm: flags.mitm ?? config.mitm,
    host: flags.host
  };
}

function daemonArgs(flags: CliFlags): string[] {
  const args = ['start'];
  if (flags.port !== undefined) args.push('--port', String(flags.port));
  if (flags.managePort !== undefined) args.push('--manage-port', String(flags.managePort));
  if (flags.socksPort !== undefined) args.push('--socks-port', String(flags.socksPort));
  if (flags.host) args.push('--host', flags.host);
  if (flags.mitm === false) args.push('--no-mitm');
  if (flags.caDir) args.push('--ca-dir', flags.caDir);
  return args;
}

async function start(flags: CliFlags): Promise<void> {
  if (flags.daemon) {
    if (!process.argv[1]) throw new Error('cannot locate CLI entry for daemon mode');
    const { spawn } = await import('node:child_process');
    const child = spawn(process.execPath, [process.argv[1], ...daemonArgs(flags)], {
      detached: true,
      stdio: 'ignore'
    });
    child.unref();
    console.log(`${PRODUCT_NAME} started in background, pid=${child.pid}`);
    return;
  }

  const config = withOverrides(await loadConfig(), flags);
  const resolution = await resolveInstance(config.port);
  if (resolution.kind !== 'free') throw new Error(describeInstanceResolution(resolution));
  if (flags.managePort !== undefined && flags.managePort !== config.port) {
    console.log(
      `${PRODUCT_NAME} note: proxy and console share one port; --manage-port ${flags.managePort} is ignored`
    );
  }
  const stored = await loadRules();
  const captures = new CaptureStore();
  let capturePort = config.port;
  const recordCapture = (ctx: RequestContext): void => {
    // 管理站点自身流量（如 favicon）不再进入抓包列表
    if (isManagementCapture(ctx, capturePort)) return;
    captures.push(ctx);
  };
  const log = (message: string) => console.log(`[${PRODUCT_NAME}] ${message}`);

  const proxy = new ForwardProxy({
    port: config.port,
    host: flags.host || '0.0.0.0',
    mitm: config.mitm,
    caDir: flags.caDir || defaultCADir(),
    upstreamProxy: config.upstreamProxy,
    rules: stored.raw,
    values: stored.values,
    onCapture: recordCapture,
    onLog: log
  });
  await proxy.init();

  const manageServer: ManageServer = new ManageServer({
    port: config.port,
    host: '127.0.0.1',
    engine: proxy.engine,
    captures,
    onRulesChanged: (raw, values) => saveRules(raw, values),
    getStatus: (): Record<string, unknown> => ({
      port: proxy.listeningPort,
      managePort: manageServer.listeningPort,
      sharedPort: true,
      pid: process.pid,
      rulesFile: config.rulesFile,
      ...localInstanceIdentity('cli', { app: `${PRODUCT_NAME} CLI (${os.hostname()})` })
    }),
    actions: {
      setSystemProxy: async (address) => {
        await systemProxy(address || '0', true);
      }
    }
  });

  const sharedServer = http.createServer();
  const sharedSockets = proxy.attach(sharedServer, (req, res) => {
    if (!isLoopbackAddress(req.socket.remoteAddress)) return denyManagement(req, res);
    void manageServer.handle(req, res);
  }, (req) => isManageRequest(req, capturePort));
  await new Promise<void>((resolve, reject) => {
    sharedServer.once('error', reject);
    sharedServer.listen(config.port, flags.host || '0.0.0.0', resolve);
  });
  const address = sharedServer.address();
  const sharedPort = typeof address === 'object' && address ? address.port : config.port;
  capturePort = sharedPort;
  proxy.setListeningPort(sharedPort);
  manageServer.setListeningPort(sharedPort);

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
    rulesFile: config.rulesFile,
    ...localInstanceIdentity('cli', { app: `${PRODUCT_NAME} CLI (${os.hostname()})` })
  });
  if (instance.pid !== process.pid) {
    await new Promise<void>((resolve) => sharedServer.close(() => resolve()));
    throw new Error(describeInstanceResolution({ kind: 'self', info: instance, status: { open: true, jproxy: true } }));
  }
  await writePid(process.pid);
  const unwatchRules = watchRulesFile([config.rulesFile, config.valuesFile], () => {
    void loadRules()
      .then((stored) => proxy.engine.setRules(stored.raw, stored.values))
      .catch((err) => log(`规则文件重新加载失败：${(err as Error).message}`));
  });
  console.log(`${PRODUCT_NAME} listening on ${flags.host || '0.0.0.0'}:${proxy.listeningPort} (proxy + console)`);
  console.log(`${PRODUCT_NAME} console: http://127.0.0.1:${proxy.listeningPort}/`);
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

async function systemProxy(value: string | undefined, quiet = false): Promise<void> {
  const config = await loadConfig();
  const port = value && value !== '0' ? Number(value.split(':').pop()) || DEFAULT_PROXY_PORT : 0;
  const host = value && value !== '0' ? value.split(':')[0] || '127.0.0.1' : '127.0.0.1';
  const commands: Array<[string, string[]]> = [];

  if (os.platform() === 'darwin') {
    const service = 'Wi-Fi';
    if (port) {
      commands.push(
        ['networksetup', ['-setwebproxy', service, host, String(port)]],
        ['networksetup', ['-setsecurewebproxy', service, host, String(port)]],
        ['networksetup', ['-setwebproxystate', service, 'on']],
        ['networksetup', ['-setsecurewebproxystate', service, 'on']]
      );
    } else {
      commands.push(
        ['networksetup', ['-setwebproxystate', service, 'off']],
        ['networksetup', ['-setsecurewebproxystate', service, 'off']]
      );
    }
  } else if (os.platform() === 'win32') {
    const key = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';
    commands.push(
      ['reg', ['add', key, '/v', 'ProxyEnable', '/t', 'REG_DWORD', '/d', port ? '1' : '0', '/f']],
      ...(port ? [['reg', ['add', key, '/v', 'ProxyServer', '/d', `${host}:${port}`, '/f']] as [string, string[]]] : [])
    );
  } else {
    commands.push(['gsettings', ['set', 'org.gnome.system.proxy', 'mode', port ? 'manual' : 'none']]);
    if (port) {
      commands.push(
        ['gsettings', ['set', 'org.gnome.system.proxy.http', 'host', host]],
        ['gsettings', ['set', 'org.gnome.system.proxy.http', 'port', String(port)]],
        ['gsettings', ['set', 'org.gnome.system.proxy.https', 'host', host]],
        ['gsettings', ['set', 'org.gnome.system.proxy.https', 'port', String(port)]]
      );
    }
  }

  for (const [cmd, args] of commands) {
    try {
      await execFileAsync(cmd, args);
    } catch (err) {
      throw new Error(`${cmd} failed: ${(err as Error).message}. 请手动设置系统代理为 ${host}:${config.port}`);
    }
  }
  if (quiet) return;
  console.log(port ? `system proxy set to ${host}:${port}` : 'system proxy disabled');
}

async function ruleCommand(args: string[]): Promise<void> {
  const config = await loadConfig();
  const stored = await loadRules();
  if (args.includes('--path')) {
    console.log(config.rulesFile);
    return;
  }
  console.log(`# ${config.rulesFile}\n${stored.raw}`);
  console.log(`# values: ${config.valuesFile}`);
}

function help(): void {
  console.log(`${PRODUCT_NAME} - rule-driven network debugger

Usage:
  jproxy start [--port 9981] [--socks-port 1080] [--no-mitm] [--daemon]
    # 代理与控制台共用 --port；--manage-port 仅兼容旧配置，已忽略
  jproxy stop
  jproxy restart
  jproxy status
  jproxy ca                       生成并安装 HTTPS 根证书
  jproxy proxy [host:port|0]      设置/关闭系统代理（0 为关闭）
  jproxy rule [--path]            查看当前规则
  jproxy help
`);
}

/** CLI 主入口，返回 Promise 便于测试 */
export async function runCLI(argv: string[]): Promise<void> {
  const [command, ...rest] = argv;
  const flags = parseFlags(rest);
  switch (command) {
    case 'start':
      return start(flags);
    case 'stop':
      return stop();
    case 'restart':
      await stop();
      return start(flags);
    case 'status':
      return status();
    case 'ca':
      return caCommand();
    case 'proxy':
      return systemProxy(rest.find((arg) => !arg.startsWith('--')));
    case 'rule':
      return ruleCommand(rest);
    case 'help':
    case undefined:
      return help();
    default:
      throw new Error(`unknown command: ${command}. Run "jproxy help" for usage.`);
  }
}
