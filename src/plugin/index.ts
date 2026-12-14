/**
 * 插件全局注册表。插件通过 npm 安装后，CLI / VSCode 启动时调用
 * registerPlugin 即可把操作符与脚本钩子注入规则引擎。
 * @module plugin
 */

import type { JProxyPlugin } from '../types';
import type { RuleEngine } from '../rules/engine';

const plugins = new Map<string, JProxyPlugin>();

export function registerPlugin(plugin: JProxyPlugin): void {
  plugins.set(plugin.name, plugin);
}

export function unregisterPlugin(name: string): void {
  plugins.delete(name);
}

export function getPlugins(): JProxyPlugin[] {
  return Array.from(plugins.values());
}

export function getPlugin(name: string): JProxyPlugin | undefined {
  return plugins.get(name);
}

/** 把已注册插件接入规则引擎 */
export function applyPlugins(engine: RuleEngine): void {
  for (const plugin of plugins.values()) {
    engine.registerPlugin(plugin);
  }
}
