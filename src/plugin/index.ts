/**
 * 插件全局注册表。插件可通过 npm 安装后由 CLI / VSCode 启动时自动加载，
 * 也可在宿主代码里直接调用 registerPlugin 注入操作符与脚本钩子。
 * @module plugin
 */

import type { JProxyPlugin, ScriptHandler } from '../types';
import type { RuleEngine } from '../rules/engine';
import { unregisterScriptHandler } from '../rules/operators';

export interface PluginDescriptor {
  name: string;
  version?: string;
  description?: string;
  source?: string;
  ui?: JProxyPlugin['ui'];
  operators: string[];
  scripts: string[];
}

const plugins = new Map<string, JProxyPlugin>();
/** 插件来源：'api' 表示宿主代码调用 registerPlugin，其余为 loader 记录的文件/npm 路径 */
const sources = new Map<string, string>();
/** 插件注册的 script:// 钩子名，用于卸载时清理全局脚本表 */
const scriptOwners = new Map<string, Set<string>>();

export function registerPlugin(plugin: JProxyPlugin, source?: string): void {
  plugins.set(plugin.name, plugin);
  if (source) sources.set(plugin.name, source);
  const scripts = scriptOwners.get(plugin.name) || new Set<string>();
  for (const name of Object.keys(plugin.scripts || {})) scripts.add(name);
  scriptOwners.set(plugin.name, scripts);
}

export function unregisterPlugin(name: string): void {
  const plugin = plugins.get(name);
  const scripts = new Set([...(scriptOwners.get(name) || []), ...Object.keys(plugin?.scripts || {})]);
  for (const script of scripts) unregisterScriptHandler(script);
  plugins.delete(name);
  sources.delete(name);
  scriptOwners.delete(name);
}

export function getPlugins(): JProxyPlugin[] {
  return Array.from(plugins.values());
}

export function getPlugin(name: string): JProxyPlugin | undefined {
  return plugins.get(name);
}

export function getPluginSource(name: string): string | undefined {
  return sources.get(name);
}

/** 返回面向管理 API / UI 的插件元数据，避免暴露函数对象 */
export function getPluginDescriptors(): PluginDescriptor[] {
  return Array.from(plugins.values()).map((plugin) => ({
    name: plugin.name,
    version: plugin.version,
    description: plugin.description,
    source: sources.get(plugin.name) || 'api',
    ui: plugin.ui,
    operators: (plugin.operators || []).map((operator) => operator.name),
    scripts: Object.keys(plugin.scripts || {})
  }));
}

/** 卸载所有由文件/npm 加载的插件，保留宿主代码直接注册的插件 */
export function unregisterLoadedPlugins(engine?: RuleEngine): void {
  const loaded = Array.from(plugins.keys()).filter((name) => sources.get(name) !== 'api');
  for (const name of loaded) {
    const plugin = plugins.get(name);
    if (engine && plugin) {
      for (const operator of plugin.operators || []) engine.unregisterOperator(operator.name);
    }
    unregisterPlugin(name);
  }
}

/** 把已注册插件接入规则引擎 */
export function applyPlugins(engine: RuleEngine): void {
  for (const plugin of plugins.values()) {
    engine.registerPlugin(plugin);
  }
}

/** 供插件 createPlugin(api) factory 使用的受限宿主 API */
export function createPluginHostApi(source = 'api'): {
  registerPlugin: (plugin: JProxyPlugin) => void;
  unregisterPlugin: (name: string) => void;
  getPlugin: (name: string) => JProxyPlugin | undefined;
} {
  return {
    registerPlugin: (plugin: JProxyPlugin) => registerPlugin(plugin, source),
    unregisterPlugin,
    getPlugin
  };
}

export type PluginScriptMap = Record<string, ScriptHandler>;
