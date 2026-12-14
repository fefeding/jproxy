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

export async function saveRules(raw: string, values: Record<string, string> = {}): Promise<void> {
  const config = await loadConfig();
  await fsp.mkdir(configDir(), { recursive: true });
  await Promise.all([
    fsp.writeFile(config.rulesFile, raw, 'utf8'),
    fsp.writeFile(config.valuesFile, JSON.stringify(values, null, 2), 'utf8')
  ]);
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
