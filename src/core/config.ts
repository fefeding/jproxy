/** 本地配置持久化（~/.jproxy） @module core/config */

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { ReverseRoute } from '../types';
import { DEFAULT_CONFIG_NAME, DEFAULT_MANAGE_PORT, DEFAULT_PROXY_PORT, DEFAULT_VALUES_NAME } from './constants';
import { defaultRulesComment } from '../rules/reference';

function localeFromEnvironment(): 'zh-CN' | 'en-US' {
  const value = process.env.LC_ALL || process.env.LANG || process.env.LC_MESSAGES || '';
  return value.toLowerCase().startsWith('en') ? 'en-US' : 'zh-CN';
}
import { safeJson } from './util';

export interface JProxyConfig {
  port: number;
  managePort: number;
  host?: string;
  mitm: boolean;
  rulesFile: string;
  valuesFile: string;
  upstreamProxy?: string;
  reverse?: ReverseRoute[];
  socksPort?: number;
  plugins?: string[];
}

export interface StoredRules {
  raw: string;
  values: Record<string, string>;
}

export function configDir(): string {
  return path.join(os.homedir(), '.jproxy');
}

export function configPath(): string {
  return path.join(configDir(), 'config.json');
}

export function pidPath(): string {
  return path.join(configDir(), 'jproxy.pid');
}

function defaultConfig(): JProxyConfig {
  const dir = configDir();
  return {
    port: DEFAULT_PROXY_PORT,
    managePort: DEFAULT_MANAGE_PORT,
    mitm: true,
    rulesFile: path.join(dir, DEFAULT_CONFIG_NAME),
    valuesFile: path.join(dir, DEFAULT_VALUES_NAME)
  };
}

export async function loadConfig(): Promise<JProxyConfig> {
  const defaults = defaultConfig();
  try {
    const raw = await fsp.readFile(configPath(), 'utf8');
    return { ...defaults, ...safeJson<Partial<JProxyConfig>>(raw, {}) };
  } catch {
    return defaults;
  }
}

export async function saveConfig(config: JProxyConfig): Promise<void> {
  await fsp.mkdir(configDir(), { recursive: true });
  await fsp.writeFile(configPath(), JSON.stringify(config, null, 2), 'utf8');
}

export async function loadRules(): Promise<StoredRules> {
  const config = await loadConfig();
  let raw = '';
  try {
    raw = await fsp.readFile(config.rulesFile, 'utf8');
  } catch {
    raw = defaultRulesComment(localeFromEnvironment());
    await saveRules(raw, {});
  }
  let values: Record<string, string> = {};
  try {
    values = JSON.parse(await fsp.readFile(config.valuesFile, 'utf8')) as Record<string, string>;
  } catch {
    values = {};
  }
  return { raw, values };
}

export interface RulesPaths {
  rulesFile?: string;
  valuesFile?: string;
}

/** 先写同目录临时文件再 rename，避免并发读时看到半截内容；失败时清理临时文件 */
export async function atomicWriteFile(file: string, data: string): Promise<void> {
  const dir = path.dirname(file);
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`);
  await fsp.mkdir(dir, { recursive: true });
  try {
    await fsp.writeFile(tmp, data, 'utf8');
    await fsp.rename(tmp, file);
  } catch (err) {
    await fsp.unlink(tmp).catch(() => undefined);
    throw err;
  }
}

export async function saveRules(raw: string, values: Record<string, string> = {}, paths: RulesPaths = {}): Promise<void> {
  const config = await loadConfig();
  const rulesFile = paths.rulesFile || config.rulesFile;
  const valuesFile = paths.valuesFile || config.valuesFile;
  // 两个文件分别原子写：先记录原值，第二个失败时回滚第一个，避免 rules 生效而 values 丢失。
  const [previousRules, previousValues] = await Promise.all([
    fsp.readFile(rulesFile, 'utf8').catch(() => undefined),
    fsp.readFile(valuesFile, 'utf8').catch(() => undefined)
  ]);
  await atomicWriteFile(rulesFile, raw);
  try {
    await atomicWriteFile(valuesFile, JSON.stringify(values, null, 2));
  } catch (err) {
    if (previousRules !== undefined) await atomicWriteFile(rulesFile, previousRules).catch(() => undefined);
    if (previousValues !== undefined) await atomicWriteFile(valuesFile, previousValues).catch(() => undefined);
    throw err;
  }
}

export function readPid(): number | undefined {
  try {
    const pid = Number(fs.readFileSync(pidPath(), 'utf8').trim());
    return Number.isFinite(pid) && pid > 0 ? pid : undefined;
  } catch {
    return undefined;
  }
}

export async function writePid(pid: number): Promise<void> {
  await fsp.mkdir(configDir(), { recursive: true });
  await fsp.writeFile(pidPath(), String(pid), 'utf8');
}

export async function removePid(): Promise<void> {
  try {
    await fsp.unlink(pidPath());
  } catch {
    // 文件不存在是正常情况
  }
}

export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** 监听规则文件（可多个）；rename 原子替换会触发目录事件，所以监听父目录并过滤文件名。
 * 同一目录多个文件只建一个 watcher，避免多实例/多文件下句柄爆炸。 */
export function watchRulesFile(files: string | string[], onChange: () => void, debounceMs = 150): () => void {
  const list = Array.isArray(files) ? files : [files];
  const dirs = new Map<string, Set<string>>();
  for (const file of list) {
    const dir = path.dirname(file);
    const name = path.basename(file);
    if (!dirs.has(dir)) dirs.set(dir, new Set());
    dirs.get(dir)!.add(name);
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const watchers: fs.FSWatcher[] = [];
  for (const [dir, names] of dirs) {
    fs.mkdirSync(dir, { recursive: true });
    const watcher = fs.watch(dir, (_event, filename) => {
      if (filename && !names.has(path.basename(String(filename)))) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = undefined;
        onChange();
      }, debounceMs);
    });
    watchers.push(watcher);
  }
  return () => {
    for (const watcher of watchers) watcher.close();
    if (timer) clearTimeout(timer);
  };
}
