/**
 * 插件加载器：从 ~/.jproxy/plugins 自动发现，或按 config.json 的 plugins 列表加载。
 * 支持 CommonJS(.cjs/.js)、ESM(.mjs)、带 package.json 的插件目录与 npm 包名。
 * 单个插件报错不会阻断代理启动，错误会汇总到管理接口与控制台。
 * @module plugin/loader
 */

import fsp from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import type { JProxyPlugin, Operator } from '../types';
import { BUILTIN_OPERATORS } from '../core/constants';
import { atomicWriteFile, configDir, loadConfig, saveConfig } from '../core/config';
import type { JProxyConfig } from '../core/config';
import type { RuleEngine } from '../rules/engine';
import { applyPlugins, createPluginHostApi, getPluginDescriptors, registerPlugin, unregisterLoadedPlugins } from './index';
import type { PluginDescriptor } from './index';

export interface PluginLoadError {
  /** 配置中的条目或解析后的文件路径 */
  source: string;
  name?: string;
  message: string;
}

export interface PluginLoadReport {
  dir: string;
  /** 显式配置的条目；auto 为 true 时为空 */
  configured: string[];
  auto: boolean;
  errors: PluginLoadError[];
}

export interface LoadPluginsOptions {
  dir?: string;
  entries?: string[];
  engine?: RuleEngine;
}

/** 避免 Rollup / esbuild 把动态 import 改写成 require，保证 .mjs 在 CJS bundle 下也能加载 */
const dynamicImport = new Function('specifier', 'return import(specifier)') as (specifier: string) => Promise<unknown>;

let lastReport: PluginLoadReport = { dir: defaultPluginsDir(), configured: [], auto: true, errors: [] };

export function defaultPluginsDir(): string {
  return process.env.JPROXY_PLUGINS_DIR || path.join(configDir(), 'plugins');
}

export async function resolvePluginsDir(): Promise<string> {
  const config = await loadConfig();
  return process.env.JPROXY_PLUGINS_DIR || config.pluginsDir || defaultPluginsDir();
}

export function getPluginReport(): PluginLoadReport {
  return lastReport;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function isFile(target: string): Promise<boolean> {
  try {
    return (await fsp.stat(target)).isFile();
  } catch {
    return false;
  }
}

/** 把插件文件/目录路径解析为入口文件路径 */
export async function resolveEntryFile(target: string): Promise<string | undefined> {
  const stat = await fsp.stat(target).catch(() => undefined);
  if (!stat) return undefined;
  if (stat.isFile()) return target;
  if (!stat.isDirectory()) return undefined;
  try {
    const pkg = JSON.parse(await fsp.readFile(path.join(target, 'package.json'), 'utf8')) as { main?: string };
    if (typeof pkg.main === 'string') {
      const main = path.resolve(target, pkg.main);
      if (await isFile(main)) return main;
    }
  } catch {
    /* 无 package.json 时回退到 index.* */
  }
  for (const name of ['index.cjs', 'index.js', 'index.mjs']) {
    const candidate = path.join(target, name);
    if (await isFile(candidate)) return candidate;
  }
  return undefined;
}

/** 自动扫描插件目录（不递归 node_modules，忽略点文件） */
export async function discoverPluginEntries(dir: string): Promise<string[]> {
  const dirents = await fsp.readdir(dir, { withFileTypes: true }).catch(() => []);
  const entries: string[] = [];
  for (const dirent of dirents) {
    if (dirent.name.startsWith('.') || dirent.name === 'node_modules') continue;
    const full = path.join(dir, dirent.name);
    if (dirent.isFile()) {
      if (/\.(cjs|mjs|js)$/i.test(dirent.name)) entries.push(full);
    } else if (dirent.isDirectory() && (await resolveEntryFile(full))) {
      entries.push(full);
    }
  }
  return entries.sort();
}

async function resolveEntry(entry: string, dir: string): Promise<string> {
  const pathLike = path.isAbsolute(entry) || entry.startsWith('.') || entry.includes('/') || entry.includes('\\');
  if (pathLike) {
    const target = path.isAbsolute(entry) ? entry : path.resolve(dir, entry);
    const file = await resolveEntryFile(target);
    if (file) return file;
    throw new Error(`plugin not found: ${entry}`);
  }
  try {
    const req = createRequire(path.join(dir, '__jproxy_loader__.cjs'));
    return req.resolve(entry);
  } catch (err) {
    throw new Error(
      `cannot resolve npm plugin "${entry}" (run: npm install --prefix "${dir}" ${entry}): ${errorMessage(err)}`
    );
  }
}

async function loadModule(file: string, dir: string): Promise<unknown> {
  const req = createRequire(path.join(dir, '__jproxy_loader__.cjs'));
  delete req.cache[file];
  if (file.toLowerCase().endsWith('.mjs')) {
    try {
      // Node 22.12+ 支持同步 require(ESM)；同时避开 vitest VM 下 new Function 的 import 限制
      return req(file);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ERR_REQUIRE_ESM') throw err;
      return dynamicImport(`${pathToFileURL(file).href}?t=${Date.now()}`);
    }
  }
  return req(file);
}

function validatePlugin(value: unknown, file: string): JProxyPlugin {
  const at = `in ${file}`;
  if (!value || typeof value !== 'object') {
    throw new Error(`plugin must export an object with a non-empty "name" (${at}, got ${typeof value})`);
  }
  const candidate = value as Partial<JProxyPlugin>;
  if (typeof candidate.name !== 'string' || !candidate.name.trim()) {
    throw new Error(`plugin must export an object with a non-empty "name" (${at})`);
  }
  if (candidate.operators !== undefined) {
    if (!Array.isArray(candidate.operators)) throw new Error(`plugin.operators must be an array (${at})`);
    for (const operator of candidate.operators as Operator[]) {
      if (!operator || typeof operator.name !== 'string' || !operator.name.trim()) {
        throw new Error(`every plugin operator needs a non-empty "name" (${at})`);
      }
      if ((BUILTIN_OPERATORS as readonly string[]).includes(operator.name)) {
        throw new Error(`operator "${operator.name}" conflicts with a built-in operator (${at})`);
      }
    }
  }
  if (candidate.scripts !== undefined) {
    if (!candidate.scripts || typeof candidate.scripts !== 'object') throw new Error(`plugin.scripts must be an object (${at})`);
    for (const [name, handler] of Object.entries(candidate.scripts)) {
      if (typeof handler !== 'function') throw new Error(`script handler "${name}" must be a function (${at})`);
    }
  }
  return { ...candidate, name: candidate.name.trim(), operators: candidate.operators, scripts: candidate.scripts } as JProxyPlugin;
}

function normalizeExports(mod: unknown, file: string): JProxyPlugin[] {
  const record = mod as Record<string, unknown> | null | undefined;
  let candidate: unknown = mod;
  if (record && typeof record === 'object') {
    if ('default' in record) candidate = record.default;
    else if ('plugin' in record) candidate = record.plugin;
  }
  const api = createPluginHostApi(file);
  const resolved = typeof candidate === 'function' ? (candidate as (api: unknown) => unknown)(api) : candidate;
  const list = Array.isArray(resolved) ? resolved : resolved ? [resolved] : [];
  return list.map((item) => validatePlugin(item, file));
}

/** 加载插件；配置未指定 plugins 时自动扫描插件目录 */
export async function loadPlugins(options: LoadPluginsOptions = {}): Promise<{ report: PluginLoadReport; plugins: PluginDescriptor[] }> {
  const dir = options.dir || (await resolvePluginsDir());
  const config: Partial<JProxyConfig> = options.entries ? {} : await loadConfig();
  const configured = options.entries ?? config.plugins ?? [];
  const auto = !options.entries && config.plugins === undefined;
  const entries = auto ? await discoverPluginEntries(dir) : configured;
  const errors: PluginLoadError[] = [];

  for (const entry of entries) {
    try {
      const file = await resolveEntry(entry, dir);
      const plugins = normalizeExports(await loadModule(file, dir), file);
      for (const plugin of plugins) registerPlugin(plugin, file);
    } catch (err) {
      errors.push({ source: entry, message: errorMessage(err) });
    }
  }

  lastReport = { dir, configured, auto, errors };
  if (options.engine) applyPlugins(options.engine);
  return { report: lastReport, plugins: getPluginDescriptors() };
}

/** 卸载文件/npm 插件并重新加载，可热替换正在运行的引擎 */
export async function reloadPlugins(options: LoadPluginsOptions = {}): Promise<{ report: PluginLoadReport; plugins: PluginDescriptor[] }> {
  unregisterLoadedPlugins(options.engine);
  return loadPlugins(options);
}

/** 在 config.json 的 plugins 列表中添加条目 */
export async function addPluginEntry(spec: string): Promise<string[]> {
  const config = await loadConfig();
  const entries = Array.isArray(config.plugins) ? [...config.plugins] : [];
  const normalized = spec.trim();
  if (!normalized) throw new Error('plugin specifier is required');
  if (!entries.includes(normalized)) entries.push(normalized);
  await saveConfig({ ...config, plugins: entries });
  return entries;
}

/** 从 config.json 的 plugins 列表中移除条目（同时兼容按插件文件名/插件名移除） */
export async function removePluginEntry(spec: string): Promise<string[]> {
  const config = await loadConfig();
  const entries = Array.isArray(config.plugins) ? [...config.plugins] : [];
  const base = path.basename(spec, path.extname(spec));
  const next = entries.filter((entry) => entry !== spec && path.basename(entry, path.extname(entry)) !== base);
  await saveConfig({ ...config, plugins: next });
  return next;
}

export function pluginTemplate(name: string): string {
  return `/**
 * jProxy 插件示例：${name}
 * 安装：把本文件放到 ~/.jproxy/plugins/（或在 config.json 的 plugins 中列出）
 * 生效：重启 jproxy / 执行 jproxy plugin reload
 */
module.exports = {
  name: '${name}',
  version: '1.0.0',
  description: 'Example jProxy plugin',
  ui: {
    title: '${name}',
    viewType: 'tools'
  },
  operators: [
    {
      name: 'x-${name}',
      description: '在响应头写入插件标记',
      onResponse(value, api) {
        api.ctx.resHeaders['x-${name}'] = api.resolve(value);
      }
    }
  ],
  scripts: {
    '${name}-hook': (_name, ctx) => {
      ctx.meta['${name}Hook'] = true;
    }
  }
};

// 规则用法示例：
// example.com  x-${name}://hello  script://${name}-hook
`;
}

/** 在插件目录创建一个可直接生效的 CommonJS 插件骨架 */
export async function scaffoldPlugin(
  name: string,
  dir?: string,
  force = false
): Promise<string> {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(name)) {
    throw new Error(`invalid plugin name "${name}" (use letters, digits, '.', '_' or '-')`);
  }
  const pluginsDir = dir || (await resolvePluginsDir());
  const file = path.join(pluginsDir, `${name}.cjs`);
  if (!force && (await isFile(file))) throw new Error(`plugin already exists: ${file} (use --force to overwrite)`);
  await atomicWriteFile(file, pluginTemplate(name));
  return file;
}
