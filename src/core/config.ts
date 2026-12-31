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
  /** 插件目录；默认 ~/.jproxy/plugins */
  pluginsDir?: string;
  /** 显式插件列表（文件/目录路径或 npm 包名）；未设置时自动扫描 pluginsDir */
  plugins?: string[];
}

export interface StoredRules {
  raw: string;
  values: Record<string, string>;
}

export interface RulesPaths {
  rulesFile?: string;
  valuesFile?: string;
}

/** 旧路径规则迁移的候选项（来自旧版 VS Code 的工作区默认路径等） */
export interface LegacyRulesCandidate extends RulesPaths {
  rulesFile: string;
}

export function configDir(): string {
  // JPROXY_HOME 供多配置隔离与自动化测试使用，优先于系统用户目录
  return process.env.JPROXY_HOME ? path.join(process.env.JPROXY_HOME, '.jproxy') : path.join(os.homedir(), '.jproxy');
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

/**
 * 统一解析规则文件的真实路径：显式指定 > config.json 中的配置 > 默认 ~/.jproxy 路径。
 * CLI 与 VS Code 扩展必须共用此函数，避免同一个用户在不同端读写不同的规则文件。
 */
export async function resolveRulesPaths(explicit: RulesPaths = {}): Promise<Required<RulesPaths>> {
  const config = await loadConfig();
  return {
    rulesFile: explicit.rulesFile || config.rulesFile,
    valuesFile: explicit.valuesFile || config.valuesFile
  };
}

/** 规则内容是否只是未修改的默认模板（空文件也视为模板，可被迁移覆盖） */
export function isDefaultRules(raw: string): boolean {
  const trimmed = raw.trim();
  return (
    trimmed === '' ||
    trimmed === defaultRulesComment('zh-CN').trim() ||
    trimmed === defaultRulesComment('en-US').trim()
  );
}

/**
 * 首次初始化规则文件：仅当目标文件不存在时创建空规则与空 values，绝不覆盖已有内容。
 * 与 loadRules 的"只读"语义分离——读取失败不再触发任何写入。
 */
export async function initializeRules(paths: Required<RulesPaths>): Promise<{ created: boolean }> {
  let created = false;
  try {
    await fsp.access(paths.rulesFile);
  } catch {
    await atomicWriteFile(paths.rulesFile, '');
    created = true;
  }
  try {
    await fsp.access(paths.valuesFile);
  } catch {
    await atomicWriteFile(paths.valuesFile, '{}');
  }
  return { created };
}

/**
 * 把旧路径（如旧版 VS Code 的工作区 .jproxy/rules.txt）的用户规则迁移到当前规则文件。
 * 仅当目标文件为空/仍是默认模板、且旧文件包含真实规则时才迁移，绝不覆盖用户已有规则。
 * 迁移成功后保留旧文件，由调用方提示用户，避免误删数据。
 */
export async function migrateLegacyRules(
  target: Required<RulesPaths>,
  candidates: LegacyRulesCandidate[]
): Promise<LegacyRulesCandidate | undefined> {
  let targetRaw = '';
  try {
    targetRaw = await fsp.readFile(target.rulesFile, 'utf8');
  } catch {
    // 目标不存在，允许迁移
  }
  if (!isDefaultRules(targetRaw)) return undefined;

  for (const candidate of candidates) {
    if (path.resolve(candidate.rulesFile) === path.resolve(target.rulesFile)) continue;
    let legacyRaw = '';
    try {
      legacyRaw = await fsp.readFile(candidate.rulesFile, 'utf8');
    } catch {
      continue;
    }
    if (isDefaultRules(legacyRaw)) continue;

    let values: Record<string, string> = {};
    const legacyValuesFile = candidate.valuesFile || path.join(path.dirname(candidate.rulesFile), 'values.json');
    try {
      values = JSON.parse(await fsp.readFile(legacyValuesFile, 'utf8')) as Record<string, string>;
    } catch {
      values = {};
    }
    await saveRules(legacyRaw, values, target);
    return candidate;
  }
  return undefined;
}

export async function saveConfig(config: JProxyConfig): Promise<void> {
  await fsp.mkdir(configDir(), { recursive: true });
  await fsp.writeFile(configPath(), JSON.stringify(config, null, 2), 'utf8');
}

/**
 * 只读加载规则：文件不存在时仅在内存返回默认模板，绝不写回磁盘。
 * 写回会让"路径变化/文件被移动"被误判为规则丢失，直接覆盖用户数据（更新后重置的根因）。
 * 需要真正创建文件时，调用方显式调用 initializeRules。
 */
export async function loadRules(paths?: Required<RulesPaths>): Promise<StoredRules> {
  const resolved = paths || (await resolveRulesPaths());
  let raw = '';
  try {
    raw = await fsp.readFile(resolved.rulesFile, 'utf8');
  } catch {
    raw = defaultRulesComment(localeFromEnvironment());
  }
  let values: Record<string, string> = {};
  try {
    values = JSON.parse(await fsp.readFile(resolved.valuesFile, 'utf8')) as Record<string, string>;
  } catch {
    values = {};
  }
  return { raw, values };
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
