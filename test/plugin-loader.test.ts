import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  RuleEngine,
  addPluginEntry,
  applyPlugins,
  createRequestContext,
  getPluginDescriptors,
  getPluginReport,
  loadPlugins,
  reloadPlugins,
  removePluginEntry,
  scaffoldPlugin,
  unregisterLoadedPlugins,
  unregisterPlugin
} from '../src/index';
import { getScriptHandler } from '../src/rules/operators';
import { runCLI } from '../src/cli';
import { configDir } from '../src/core/config';

let tempHome: string;
let pluginsDir: string;
let savedJproxyHome: string | undefined;
let savedPluginsEnv: string | undefined;

const registered: string[] = [];

beforeAll(async () => {
  savedJproxyHome = process.env.JPROXY_HOME;
  savedPluginsEnv = process.env.JPROXY_PLUGINS_DIR;
  tempHome = await fsp.mkdtemp(path.join(os.tmpdir(), 'jproxy-plugin-test-'));
  process.env.JPROXY_HOME = tempHome;
  delete process.env.JPROXY_PLUGINS_DIR;
  pluginsDir = path.join(configDir(), 'plugins');
  await fsp.mkdir(pluginsDir, { recursive: true });
});

afterAll(async () => {
  if (savedJproxyHome === undefined) delete process.env.JPROXY_HOME;
  else process.env.JPROXY_HOME = savedJproxyHome;
  if (savedPluginsEnv === undefined) delete process.env.JPROXY_PLUGINS_DIR;
  else process.env.JPROXY_PLUGINS_DIR = savedPluginsEnv;
  await fsp.rm(tempHome, { recursive: true, force: true });
});

beforeEach(async () => {
  unregisterLoadedPlugins();
  await fsp.rm(pluginsDir, { recursive: true, force: true });
  await fsp.mkdir(pluginsDir, { recursive: true });
});

afterEach(() => {
  unregisterLoadedPlugins();
  for (const name of registered.splice(0)) unregisterPlugin(name);
});

async function apply(engine: RuleEngine, url = 'http://example.com/test'): Promise<ReturnType<typeof createRequestContext>> {
  const ctx = createRequestContext({ method: 'GET', url, reqHeaders: {} });
  await engine.applyRequest(ctx);
  await engine.applyResponse(ctx);
  return ctx;
}

describe('文件插件加载器', () => {
  it('自动发现 CJS/目录包/ESM，并隔离单个插件的加载错误', async () => {
    await fsp.writeFile(
      path.join(pluginsDir, 'alpha.cjs'),
      `module.exports = {
        name: 'alpha',
        version: '1.0.0',
        description: 'alpha plugin',
        ui: { title: 'Alpha', viewType: 'tools' },
        operators: [{
          name: 'x-alpha',
          onResponse(value, api) { api.ctx.resHeaders['x-alpha'] = api.resolve(value); }
        }],
        scripts: { 'alpha-hook': (_name, ctx) => { ctx.meta.alpha = true; } }
      };`
    );
    const pkgDir = path.join(pluginsDir, 'beta-pkg');
    await fsp.mkdir(pkgDir);
    await fsp.writeFile(path.join(pkgDir, 'package.json'), JSON.stringify({ name: 'beta-pkg', main: 'main.cjs' }));
    await fsp.writeFile(
      path.join(pkgDir, 'main.cjs'),
      `module.exports = (api) => {
        api.registerPlugin({
          name: 'beta',
          operators: [{ name: 'x-beta', onRequest(value, api) { api.ctx.reqHeaders['x-beta'] = value; } }]
        });
      };`
    );
    await fsp.writeFile(
      path.join(pluginsDir, 'gamma.mjs'),
      `export default {
        name: 'gamma',
        operators: [{ name: 'x-gamma', onRequest(_value, api) { api.ctx.meta.gamma = true; } }]
      };`
    );
    await fsp.writeFile(path.join(pluginsDir, 'broken.cjs'), 'module.exports = { name: "" };');

    const { report, plugins } = await loadPlugins({ dir: pluginsDir });
    expect(report.auto).toBe(true);
    expect(plugins.map((p) => p.name).sort()).toEqual(['alpha', 'beta', 'gamma']);
    expect(report.errors).toHaveLength(1);
    expect(report.errors[0].source).toContain('broken.cjs');
    expect(getPluginReport().errors).toHaveLength(1);

    const engine = new RuleEngine({
      raw: 'example.com  x-alpha://hi  x-beta://b  x-gamma://g  script://alpha-hook'
    });
    expect(plugins).toHaveLength(3);
    // ForwardProxy 会自动调用 applyPlugins；这里直接注册以验证加载结果
    applyPlugins(engine);
    const ctx = await apply(engine);
    expect(ctx.resHeaders['x-alpha']).toBe('hi');
    expect(ctx.reqHeaders['x-beta']).toBe('b');
    expect(ctx.meta.gamma).toBe(true);
    expect(ctx.meta.alpha).toBe(true);
    expect(getPluginDescriptors().find((p) => p.name === 'alpha')?.source).toContain('alpha.cjs');
  });

  it('支持显式条目列表并拒绝与内置操作符重名', async () => {
    await fsp.writeFile(
      path.join(pluginsDir, 'ok.cjs'),
      'module.exports = { name: "ok", operators: [{ name: "x-ok" }] };'
    );
    await fsp.writeFile(
      path.join(pluginsDir, 'clash.cjs'),
      'module.exports = { name: "clash", operators: [{ name: "statusCode" }] };'
    );
    const { report, plugins } = await loadPlugins({ dir: pluginsDir, entries: ['./ok.cjs', './clash.cjs', './missing.cjs'] });
    expect(report.auto).toBe(false);
    expect(plugins.map((p) => p.name)).toEqual(['ok']);
    expect(report.errors).toHaveLength(2);
    expect(report.errors.map((e) => e.message).join(' ')).toContain('built-in operator');
  });

  it('reloadPlugins 能卸载旧操作符与脚本钩子并加载新版本', async () => {
    const file = path.join(pluginsDir, 'switch.cjs');
    await fsp.writeFile(
      file,
      `module.exports = {
        name: 'switch',
        operators: [{ name: 'x-switch', onRequest(_v, api) { api.ctx.meta.version = 1; } }],
        scripts: { 'switch-hook': (_n, ctx) => { ctx.meta.v1 = true; } }
      };`
    );
    const engine = new RuleEngine({ raw: 'example.com  x-switch://1  script://switch-hook' });
    await loadPlugins({ dir: pluginsDir, engine });
    expect(engine.operatorNames()).toContain('x-switch');
    expect(getScriptHandler('switch-hook')).toBeTypeOf('function');

    await fsp.writeFile(
      file,
      `module.exports = {
        name: 'switch',
        operators: [{ name: 'x-switch2', onRequest(_v, api) { api.ctx.meta.version = 2; } }],
        scripts: { 'switch-hook2': (_n, ctx) => { ctx.meta.v2 = true; } }
      };`
    );
    const { plugins } = await reloadPlugins({ dir: pluginsDir, engine });
    expect(plugins.map((p) => p.name)).toEqual(['switch']);
    expect(engine.operatorNames()).not.toContain('x-switch');
    expect(engine.operatorNames()).toContain('x-switch2');
    expect(getScriptHandler('switch-hook')).toBeUndefined();
    expect(getScriptHandler('switch-hook2')).toBeTypeOf('function');
  });

  it('脚手架生成可直接加载的插件文件', async () => {
    const file = await scaffoldPlugin('demo-plugin', pluginsDir);
    expect(file).toBe(path.join(pluginsDir, 'demo-plugin.cjs'));
    const { plugins } = await loadPlugins({ dir: pluginsDir });
    expect(plugins.map((p) => p.name)).toEqual(['demo-plugin']);
    expect(plugins[0].operators).toEqual(['x-demo-plugin']);
    expect(plugins[0].scripts).toEqual(['demo-plugin-hook']);
    await expect(scaffoldPlugin('demo-plugin', pluginsDir)).rejects.toThrow('already exists');
  });

  it('config.json 的 plugins 列表可增删', async () => {
    expect(await addPluginEntry('./a.cjs')).toEqual(['./a.cjs']);
    expect(await addPluginEntry('./b.cjs')).toEqual(['./a.cjs', './b.cjs']);
    expect(await addPluginEntry('./a.cjs')).toEqual(['./a.cjs', './b.cjs']);
    expect(await removePluginEntry('a')).toEqual(['./b.cjs']);
  });
});

describe('jproxy plugin CLI', () => {
  it('支持 path/init/list/doctor/remove', async () => {
    await runCLI(['plugin', 'path']);
    await runCLI(['plugin', 'init', 'cli-plugin']);
    const file = path.join(pluginsDir, 'cli-plugin.cjs');
    expect(await fsp.readFile(file, 'utf8')).toContain("name: 'cli-plugin'");
    await runCLI(['plugin', 'list']);
    await runCLI(['plugin', 'doctor']);
    await runCLI(['plugin', 'add', './cli-plugin.cjs']);
    expect(await addPluginEntry('./cli-plugin.cjs')).toContain('./cli-plugin.cjs');
    await runCLI(['plugin', 'remove', 'cli-plugin']);
    await expect(runCLI(['plugin', 'unknown'])).rejects.toThrow('unknown plugin subcommand');
  });
});
