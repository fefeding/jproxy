#!/usr/bin/env node
/**
 * 开发模式启动器：监听源码变更，自动重新构建并重启代理进程。
 * 不依赖第三方 watch 工具，Windows / macOS / Linux 均可使用。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(path.join(root, 'package.json'));
const rollupCli = require.resolve('rollup/dist/bin/rollup');
const cliEntry = path.join(root, 'bin/jproxy.js');
const distEntry = pathToFileURL(path.join(root, 'dist/jproxy.esm.js')).href;
const cliArgs = process.argv.slice(2);

const log = (message) => console.log(`[jproxy:dev] ${message}`);
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let child = null;
let timer = null;
let building = false;
let pending = false;
let stopping = false;
let restarting = false;
let firstStart = true;
const watchers = [];

function build() {
  return new Promise((resolve) => {
    const proc = spawn(process.execPath, [rollupCli, '-c', path.join(root, 'rollup.config.mjs')], {
      cwd: root,
      stdio: 'inherit'
    });
    proc.once('error', (err) => {
      console.error(err);
      resolve(false);
    });
    proc.once('exit', (code) => resolve(code === 0));
  });
}

async function cleanupInstance(pid) {
  if (!pid) return;
  try {
    const api = await import(distEntry);
    await api.releaseInstance(pid);
    if ((await api.readPid()) === pid) await api.removePid();
  } catch (err) {
    log(`清理实例信息失败：${err instanceof Error ? err.message : String(err)}`);
  }
}

async function stopChild() {
  const target = child;
  if (!target || target.exitCode !== null || target.signalCode !== null) return;
  const exited = new Promise((resolve) => target.once('exit', resolve));
  await Promise.race([exited, delay(300)]);
  if (target.exitCode === null && target.signalCode === null) target.kill();
  await exited;
  await cleanupInstance(target.pid);
}

function startChild() {
  // 首次启动自动打开控制台页面（附着已有实例时同样生效）；后续热重启不重复开新标签
  const openFlag = firstStart && !cliArgs.includes('--open') ? ['--open'] : [];
  firstStart = false;
  child = spawn(process.execPath, [cliEntry, 'start', ...openFlag, ...cliArgs], { cwd: root, stdio: 'inherit' });
  const started = child;
  started.once('exit', (code, signal) => {
    if (child !== started) return;
    child = null;
    void cleanupInstance(started.pid);
    if (!stopping && !restarting) {
      log(`进程已退出 (${signal || code})，等待下一次文件变更`);
    }
  });
}

function scheduleRebuild() {
  if (stopping) return;
  clearTimeout(timer);
  timer = setTimeout(() => void rebuild(), 500);
}

async function rebuild() {
  if (building) {
    pending = true;
    return;
  }
  building = true;
  restarting = true;
  log('检测到变更，重新构建...');
  const ok = await build();
  if (ok) {
    await stopChild();
    startChild();
    log('已重启');
  } else {
    log('构建失败，保持当前进程运行');
  }
  building = false;
  restarting = false;
  if (pending) {
    pending = false;
    scheduleRebuild();
  }
}

function onChange(event, filename) {
  if (stopping) return;
  if (!filename) return;
  const target = path.resolve(root, String(filename));
  const relative = path.relative(root, target);
  if (process.env.JPROXY_DEV_DEBUG) log(`watch: ${event} ${relative}`);
  if (relative.split(path.sep)[0] === 'dist') return;
  if (!/\.(ts|js|mjs|json)$/i.test(relative)) return;
  try {
    if (fs.statSync(target).isDirectory()) return;
  } catch {
    // 文件被删除时 stat 会失败，仍然需要重新构建
  }
  scheduleRebuild();
}

function watch(target, recursive) {
  const watcher = fs.watch(target, recursive ? { recursive: true } : {}, onChange);
  watcher.on('error', (err) => log(`监听 ${target} 失败：${err.message}`));
  watchers.push(watcher);
}

function watchTree(dir) {
  try {
    watch(dir, true);
  } catch (err) {
    if (err.code !== 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM') throw err;
    const stack = [dir];
    while (stack.length) {
      const current = stack.pop();
      watch(current, false);
      for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
        if (entry.isDirectory()) stack.push(path.join(current, entry.name));
      }
    }
  }
}

function setupWatch() {
  watchTree(path.join(root, 'src'));
  for (const file of ['rollup.config.mjs', 'tsconfig.json', 'package.json', 'bin/jproxy.js']) {
    watch(path.join(root, file), false);
  }
}

async function shutdown(code = 0) {
  if (stopping) return;
  stopping = true;
  clearTimeout(timer);
  for (const watcher of watchers) watcher.close();
  await stopChild();
  process.exit(code);
}

process.once('SIGINT', () => void shutdown(0));
process.once('SIGTERM', () => void shutdown(0));

log('首次构建...');
if (!(await build())) {
  log('构建失败，未启动');
  process.exit(1);
}
setupWatch();
startChild();
log('已启动，修改 src/ 下的文件会自动构建并重启');
