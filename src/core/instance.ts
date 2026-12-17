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

export async function probePort(port: number): Promise<PortStatus> {
  if (!port || !(await canConnect(port))) return { open: false, jproxy: false };
  const status = await getJson(port, '/api/status');
  const product = typeof status?.product === 'string' ? status.product : undefined;
  const pid = typeof status?.pid === 'number' && status.pid > 0 ? status.pid : undefined;
  return {
    open: true,
    jproxy: !!status && (product === PRODUCT_NAME || 'captures' in status),
    product,
    pid
  };
}

export async function resolveInstance(port: number): Promise<InstanceResolution> {
  const status = await probePort(port);
  const info = await readInstance(port);

  if (!status.open) {
    if (info && !isProcessAlive(info.pid)) await releaseInstance(info.pid);
    return { kind: 'free', port };
  }

  if (status.jproxy && info && info.port === port && isProcessAlive(info.pid)) {
    return { kind: 'self', info, status };
  }
  if (status.jproxy) return { kind: 'foreign-jproxy', port, info, status };
  return { kind: 'foreign', port, status };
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
    // 实例文件仍在但记录端口不一致（或异常）：把已知归属显示出来，便于用户定位。
    if (resolution.info) {
      return `${PRODUCT_NAME} 已在运行：${describeOwner(resolution.info)}，端口 ${resolution.info.port}（与请求端口 ${resolution.port} 不一致）`;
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
