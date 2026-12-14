/**
 * jproxy 命令行入口：start / stop / restart / status / ca / proxy / rule / help。
 * 与 whistle 的 w2 命令保持相近的使用心智。
 * @module cli
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import os from 'node:os';
import type { ProxyHandle } from './types';
import type { JProxyConfig } from './core/config';
import {
  isProcessAlive,
  loadConfig,
  loadRules,
  pidPath,
  readPid,
  removePid,
  saveRules,
  writePid
} from './core/config';
import { CaptureStore } from './core/capture-store';
import { defaultCADir, ensureCA, CertificateManager } from './cert/ca';
import { ForwardProxy } from './proxy/forward';
import { ReverseProxy } from './proxy/reverse';
import { Socks5Server } from './proxy/socks5';
import { ManageServer } from './manage/server';
import { DEFAULT_PROXY_PORT, PRODUCT_NAME } from './core/constants';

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
  const stored = await loadRules();
  const captures = new CaptureStore();
  const log = (message: string) => console.log(`[${PRODUCT_NAME}] ${message}`);

  const proxy = new ForwardProxy({
    port: config.port,
    host: flags.host || '0.0.0.0',
    mitm: config.mitm,
    caDir: flags.caDir || defaultCADir(),
    upstreamProxy: config.upstreamProxy,
    rules: stored.raw,
    values: stored.values,
    onCapture: (ctx) => captures.push(ctx),
    onLog: log
  });
  await proxy.listen();

  const manageServer: ManageServer = new ManageServer({
    port: config.managePort,
    host: flags.host || '127.0.0.1',
    engine: proxy.engine,
    captures,
    onRulesChanged: (raw, values) => saveRules(raw, values),
    getStatus: (): Record<string, unknown> => ({
      port: proxy.listeningPort,
      managePort: manageServer.listeningPort,
      pid: process.pid,
      rulesFile: config.rulesFile
    }),
    actions: {
      setSystemProxy: async (address) => {
        await systemProxy(address || '0', true);
      }
    }
  });
  const manage = await manageServer.listen();

  const handles: ProxyHandle[] = [manage];
  if (config.reverse?.length) {
    const reverse = await new ReverseProxy({
      port: 0,
      host: flags.host || '0.0.0.0',
      routes: config.reverse,
      rules: stored.raw,
      values: stored.values,
      onCapture: (ctx) => captures.push(ctx),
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

  await writePid(process.pid);
  console.log(`${PRODUCT_NAME} proxy listening on ${flags.host || '0.0.0.0'}:${proxy.listeningPort}`);
  console.log(`${PRODUCT_NAME} console: http://127.0.0.1:${manage.listeningPort}/`);
  console.log(`pid file: ${pidPath()}`);

  const shutdown = async () => {
    await removePid();
    await Promise.all(handles.map((handle) => handle.close().catch(() => undefined)));
    await proxy.close().catch(() => undefined);
    process.exit(0);
  };
  process.once('SIGINT', () => void shutdown());
  process.once('SIGTERM', () => void shutdown());
}

async function stop(): Promise<void> {
  const pid = readPid();
  if (!pid || !isProcessAlive(pid)) {
    await removePid();
    console.log(`${PRODUCT_NAME} is not running`);
    return;
  }
  process.kill(pid, 'SIGTERM');
  await removePid();
  console.log(`${PRODUCT_NAME} stopped (pid=${pid})`);
}

async function status(): Promise<void> {
  const pid = readPid();
  const config = await loadConfig();
  if (!pid || !isProcessAlive(pid)) {
    console.log(`${PRODUCT_NAME} is not running`);
    return;
  }
  console.log(`${PRODUCT_NAME} is running (pid=${pid})`);
  console.log(`proxy port: ${config.port}, console port: ${config.managePort}`);
  console.log(`console: http://127.0.0.1:${config.managePort}/`);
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
  jproxy start [--port 8899] [--manage-port 8900] [--socks-port 1080] [--no-mitm] [--daemon]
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
