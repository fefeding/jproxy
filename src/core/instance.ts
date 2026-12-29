/** 跨 CLI / 扩展的统一实例锁、端口探测与停止请求 @module core/instance */

import fsp from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import os from 'node:os';
import { PRODUCT_NAME } from './constants';
import { atomicWriteFile, configDir, isProcessAlive, readPid, removePid } from './config';

export type InstanceOwner = 'cli' | 'vscode';

export interface InstanceInfo {
  pid: number;
  port: number;
  owner: InstanceOwner;
  startedAt: number;
  /** 应用名（如 Visual Studio Code / CodeBuddy / jproxy CLI），用于区分多个代码工具 */
  app?: string;
  /** 主机名，跨机器协作时区分归属 */
  host?: string;
  /** 工作区目录名，区分同一代码工具的不同窗口 */
  workspace?: string;
  /** 实例实际使用的规则文件路径，复用方据此展示与监听 */
  rulesFile?: string;
  /** 管理 API 写操作的本地令牌；仅存于用户目录的 instance.json，不通过 /api/status 暴露 */
  manageToken?: string;
}

export function localInstanceIdentity(owner: InstanceOwner, extra: Partial<InstanceInfo> = {}): Pick<InstanceInfo, 'owner' | 'app' | 'host' | 'workspace'> {
  return {
    owner,
    app: extra.app || (owner === 'cli' ? `${PRODUCT_NAME} CLI` : 'editor extension'),
    host: extra.host || os.hostname(),
    workspace: extra.workspace
  };
}

export interface PortStatus {
  open: boolean;
  jproxy: boolean;
  product?: string;
  pid?: number;
  /** /api/status 自报的实例身份；比磁盘上的实例锁更及时可靠 */
  info?: InstanceInfo;
}

export type InstanceResolution =
  | { kind: 'self'; info: InstanceInfo; status: PortStatus }
  | { kind: 'foreign-jproxy'; port: number; info?: InstanceInfo; status: PortStatus }
  | { kind: 'foreign'; port: number; status: PortStatus }
  | { kind: 'free'; port: number };

export interface StopControl {
  id: string;
  action: 'stop';
  pid: number;
  port: number;
  from: number;
  createdAt: number;
}

export function instancePath(): string {
  return path.join(configDir(), 'instance.json');
}

export function controlPath(): string {
  return path.join(configDir(), 'stop-request.json');
}

export async function readInstance(port?: number): Promise<InstanceInfo | undefined> {
  try {
    const raw = await fsp.readFile(instancePath(), 'utf8');
    const value = JSON.parse(raw) as Partial<InstanceInfo>;
    if (
      typeof value.pid === 'number' &&
      value.pid > 0 &&
      typeof value.port === 'number' &&
      value.port > 0 &&
      (value.owner === 'cli' || value.owner === 'vscode') &&
      typeof value.startedAt === 'number'
    ) {
      return value as InstanceInfo;
    }
  } catch {
    /* fall through to legacy pid file */
  }
  const legacyPid = readPid();
  if (legacyPid && port && isProcessAlive(legacyPid)) {
    return { pid: legacyPid, port, owner: 'cli', startedAt: 0 };
  }
  return undefined;
}

export async function writeInstance(info: InstanceInfo): Promise<void> {
  await atomicWriteFile(instancePath(), JSON.stringify(info, null, 2));
}

/** 原子创建锁；已存在且进程仍存活时返回已有实例，不覆盖。 */
export async function acquireInstance(info: InstanceInfo): Promise<InstanceInfo> {
  await fsp.mkdir(configDir(), { recursive: true });
  try {
    await fsp.writeFile(instancePath(), JSON.stringify(info, null, 2), { encoding: 'utf8', flag: 'wx' });
    return info;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
  }
  const existing = await readInstance(info.port);
  if (existing && isProcessAlive(existing.pid)) return existing;
  await fsp.unlink(instancePath()).catch(() => undefined);
  try {
    await fsp.writeFile(instancePath(), JSON.stringify(info, null, 2), { encoding: 'utf8', flag: 'wx' });
    return info;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    const raced = await readInstance(info.port);
    if (raced && isProcessAlive(raced.pid)) return raced;
    throw err;
  }
}

export async function releaseInstance(pid: number): Promise<void> {
  const info = await readInstance();
  if (info && info.pid === pid) await fsp.unlink(instancePath()).catch(() => undefined);
  // 旧版 jproxy.pid 可能指向同一进程，遗留会让旧客户端误判“仍在运行”。
  // 仅在该 pid 已不是存活进程、或与实例锁一致时清理，避免误删其他实例。
  const legacyPid = readPid();
  if (legacyPid === pid && !isProcessAlive(pid)) await removePid();
}

function canConnect(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    const done = (value: boolean) => {
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(500, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

function getJson(port: number, route: string, timeoutMs = 800): Promise<Record<string, unknown> | undefined> {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: route, timeout: timeoutMs }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
      res.on('end', () => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>);
        } catch {
          resolve(undefined);
        }
      });
    });
    req.once('timeout', () => req.destroy());
    req.once('error', () => resolve(undefined));
  });
}

function statusIdentity(status: Record<string, unknown> | undefined, port: number): InstanceInfo | undefined {
  const pid = typeof status?.pid === 'number' && status.pid > 0 ? status.pid : undefined;
  const owner = status?.owner === 'cli' || status?.owner === 'vscode' ? status.owner : undefined;
  if (!pid || !owner || !isProcessAlive(pid)) return undefined;
  return {
    pid,
    port,
    owner,
    startedAt: 0,
    app: typeof status?.app === 'string' ? status.app : undefined,
    host: typeof status?.host === 'string' ? status.host : undefined,
    workspace: typeof status?.workspace === 'string' ? status.workspace : undefined,
    rulesFile: typeof status?.rulesFile === 'string' ? status.rulesFile : undefined
  };
}

export async function probePort(port: number): Promise<PortStatus> {
  if (!port || !(await canConnect(port))) return { open: false, jproxy: false };
  const status = await getJson(port, '/api/status');
  const product = typeof status?.product === 'string' ? status.product : undefined;
  const pid = typeof status?.pid === 'number' && status.pid > 0 ? status.pid : undefined;
  const jproxy = !!status && (product === PRODUCT_NAME || 'captures' in status);
  return {
    open: true,
    jproxy,
    product,
    pid,
    info: jproxy ? statusIdentity(status, port) : undefined
  };
}

/** 仅当磁盘锁仍与已读到的过期锁一致时才替换，避免覆盖并发 acquireInstance 创建的新实例 */
async function repairStaleInstance(stale: InstanceInfo | undefined, next: InstanceInfo): Promise<void> {
  await fsp.mkdir(configDir(), { recursive: true });
  const target = instancePath();
  const payload = JSON.stringify(next, null, 2);
  try {
    await fsp.writeFile(target, payload, { encoding: 'utf8', flag: 'wx' });
    return;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
  }
  const current = await readInstance();
  if (JSON.stringify(current) !== JSON.stringify(stale)) return;
  await fsp.unlink(target).catch(() => undefined);
  await fsp.writeFile(target, payload, { encoding: 'utf8', flag: 'wx' }).catch(() => undefined);
}

export async function resolveInstance(port: number): Promise<InstanceResolution> {
  const status = await probePort(port);
  const info = await readInstance(port);

  if (!status.open) {
    if (info && !isProcessAlive(info.pid)) await releaseInstance(info.pid);
    return { kind: 'free', port };
  }

  if (status.jproxy) {
    // /api/status 是端口上正在服务的实例自报的身份，能改正在 Windows 上 isProcessAlive 误判
    // 或旧进程异常退出遗留的过期实例锁；只有旧版没有自报身份时才回退到磁盘锁。
    const remote = status.info;
    const lockValid = !!info && info.port === port && isProcessAlive(info.pid);
    if (remote) {
      const sameLock = lockValid && info.pid === remote.pid;
      const effective: InstanceInfo = {
        ...remote,
        startedAt: sameLock ? info.startedAt : 0,
        // 管理令牌只来自磁盘锁（本地文件），绝不采信 /api/status 自报内容
        ...(sameLock && info.manageToken ? { manageToken: info.manageToken } : {})
      };
      if (!sameLock) await repairStaleInstance(info, effective);
      return { kind: 'self', info: effective, status };
    }
    if (lockValid) return { kind: 'self', info, status };
    return { kind: 'foreign-jproxy', port, info, status };
  }
  return { kind: 'foreign', port, status };
}

/** 默认端口被占用时向后探测的候选端口个数（9981 起默认覆盖 9981~10080） */
export const PORT_FALLBACK_ATTEMPTS = 100;

/** 从 basePort 起生成连续的候选端口；0 表示交给操作系统分配，不做探测。 */
export function candidatePorts(basePort: number, attempts = PORT_FALLBACK_ATTEMPTS): number[] {
  if (!Number.isInteger(basePort) || basePort < 0 || basePort > 65535) return [];
  if (basePort === 0) return [0];
  const end = Math.min(65535, basePort + Math.max(1, attempts) - 1);
  const ports: number[] = [];
  for (let port = basePort; port <= end; port++) ports.push(port);
  return ports;
}

/**
 * 为启动挑选端口：CLI 与多个编辑器窗口共用这条确定性序列。
 * 命中已有 jProxy 实例时返回 existing 以便直接复用；被其他进程占用则跳过；空闲则返回 port。
 */
export interface InstancePortResolution {
  port: number;
  /** 已存在的 jProxy 实例，命中时直接复用，不再启动新监听 */
  existing?: InstanceInfo;
}

export async function resolveStartPort(
  basePort: number,
  attempts = PORT_FALLBACK_ATTEMPTS
): Promise<InstancePortResolution> {
  const ports = candidatePorts(basePort, attempts);
  if (!ports.length) throw new Error(`invalid starting port: ${basePort}`);
  if (ports[0] === 0) return { port: 0 };
  for (const port of ports) {
    const resolution = await resolveInstance(port);
    if (resolution.kind === 'self') return { port: resolution.info.port, existing: resolution.info };
    if (resolution.kind === 'free') return { port };
  }
  throw new Error(`no available port in ${ports[0]}-${ports[ports.length - 1]}`);
}

/** 监听阶段遇到端口已被占用（或无权绑定）时，由调用方切换到下一个候选端口。 */
export function isPortInUseError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return code === 'EADDRINUSE' || code === 'EACCES';
}

/** 由 /api/status 自报身份与磁盘实例锁合并出共享连接信息；仅匹配的锁才提供管理令牌。 */
export function instanceInfoFromStatus(
  port: number,
  status: PortStatus,
  lock?: InstanceInfo
): InstanceInfo | undefined {
  const pid = status.info?.pid || status.pid || lock?.pid || 0;
  if (!pid) return undefined;
  const matchesLock = !!lock && lock.pid === pid && lock.port === port;
  if (status.info) {
    return {
      ...status.info,
      startedAt: matchesLock ? lock!.startedAt : 0,
      ...(matchesLock && lock!.manageToken ? { manageToken: lock!.manageToken } : {})
    };
  }
  if (matchesLock) return { ...lock! };
  return {
    pid,
    port,
    owner: lock?.owner === 'vscode' ? 'vscode' : 'cli',
    startedAt: lock?.startedAt || 0,
    app: lock?.app,
    host: lock?.host,
    workspace: lock?.workspace,
    rulesFile: lock?.rulesFile
  };
}

function describeOwner(info: InstanceInfo): string {
  const parts = [info.owner === 'cli' ? 'CLI' : '编辑器扩展'];
  if (info.app) parts.push(info.app);
  if (info.workspace) parts.push(`工作区 ${info.workspace}`);
  if (info.host) parts.push(`主机 ${info.host}`);
  parts.push(`进程 ${info.pid}`);
  return parts.join(' · ');
}

export function describeInstanceResolution(resolution: InstanceResolution): string {
  if (resolution.kind === 'self') {
    return `${PRODUCT_NAME} 已在运行：${describeOwner(resolution.info)}，端口 ${resolution.info.port}`;
  }
  if (resolution.kind === 'foreign-jproxy') {
    // 实例文件仍在但记录端口不一致（或归属已过期）：把已知归属显示出来，便于用户定位。
    if (resolution.info) {
      const mismatch = resolution.info.port !== resolution.port
        ? `（与请求端口 ${resolution.port} 不一致）`
        : '（实例归属信息已过期）';
      return `${PRODUCT_NAME} 已在运行：${describeOwner(resolution.info)}，端口 ${resolution.info.port}${mismatch}`;
    }
    return `端口 ${resolution.port} 已被 ${PRODUCT_NAME} 实例占用，但未找到可识别的实例归属文件`;
  }
  if (resolution.kind === 'foreign') {
    return `端口 ${resolution.port} 已被其他进程占用，不是 ${PRODUCT_NAME} 实例`;
  }
  return '';
}

export async function writeStopControl(control: Omit<StopControl, 'action' | 'createdAt'>): Promise<void> {
  const value: StopControl = { ...control, action: 'stop', createdAt: Date.now() };
  await atomicWriteFile(controlPath(), JSON.stringify(value, null, 2));
}

export async function readStopControl(): Promise<StopControl | undefined> {
  try {
    const value = JSON.parse(await fsp.readFile(controlPath(), 'utf8')) as Partial<StopControl>;
    if (
      value.action !== 'stop' ||
      typeof value.pid !== 'number' ||
      typeof value.port !== 'number' ||
      typeof value.id !== 'string'
    ) {
      return undefined;
    }
    return value as StopControl;
  } catch {
    return undefined;
  }
}

export async function removeStopControl(id?: string): Promise<void> {
  if (id) {
    const current = await readStopControl();
    if (current && current.id !== id) return;
  }
  await fsp.unlink(controlPath()).catch(() => undefined);
}

/** 请求实例停止：CLI 可直接 SIGTERM；其他编辑器扩展通过控制文件协作，避免误杀宿主。 */
export async function requestInstanceStop(info: InstanceInfo, from: number): Promise<'signal' | 'requested'> {
  if (info.owner === 'cli') {
    if (isProcessAlive(info.pid)) process.kill(info.pid, 'SIGTERM');
    await releaseInstance(info.pid);
    return 'signal';
  }
  await writeStopControl({
    id: `${from}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    pid: info.pid,
    port: info.port,
    from
  });
  return 'requested';
}
