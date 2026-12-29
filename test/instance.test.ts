import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fsp from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {
  atomicWriteFile,
  configPath,
  initializeRules,
  isDefaultRules,
  loadRules,
  migrateLegacyRules,
  readPid,
  resolveRulesPaths,
  saveRules,
  watchRulesFile,
  writePid
} from '../src/core/config';
import { PRODUCT_NAME } from '../src/core/constants';
import { defaultRulesComment } from '../src/rules/reference';
import {
  acquireInstance,
  candidatePorts,
  describeInstanceResolution,
  instanceInfoFromStatus,
  isPortInUseError,
  localInstanceIdentity,
  PORT_FALLBACK_ATTEMPTS,
  probePort,
  readInstance,
  releaseInstance,
  resolveInstance,
  resolveStartPort,
  writeInstance
} from '../src/core/instance';

describe('统一实例锁与原子写入', () => {
  let temp: string;
  let originalHome: string | undefined;
  let originalUserProfile: string | undefined;

  beforeEach(async () => {
    originalHome = process.env.HOME;
    originalUserProfile = process.env.USERPROFILE;
    temp = await fsp.mkdtemp(path.join(os.tmpdir(), 'jproxy-instance-'));
    process.env.HOME = temp;
    process.env.USERPROFILE = temp;
    await fsp.mkdir(path.join(temp, '.jproxy'), { recursive: true });
  });

  afterEach(async () => {
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    if (originalUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = originalUserProfile;
    await fsp.rm(temp, { recursive: true, force: true });
  });

  it('写入、读取并只释放自己的实例锁', async () => {
    const info = { pid: process.pid, port: 19991, owner: 'cli' as const, startedAt: Date.now() };
    await writeInstance(info);
    expect(await readInstance()).toEqual(info);
    await releaseInstance(process.pid + 1000);
    expect(await readInstance()).toEqual(info);
    await releaseInstance(process.pid);
    expect(await readInstance()).toBeUndefined();
  });

  it('已有存活实例时 acquireInstance 不覆盖', async () => {
    const info = { pid: process.pid, port: 19992, owner: 'cli' as const, startedAt: Date.now() };
    await writeInstance(info);
    const result = await acquireInstance({ pid: process.pid + 1000, port: 19993, owner: 'vscode', startedAt: 0 });
    expect(result).toEqual(info);
    expect(await readInstance()).toEqual(info);
  });

  it('atomicWriteFile 不留临时文件', async () => {
    const dir = path.join(temp, '.jproxy');
    const file = path.join(dir, 'rules.txt');
    await atomicWriteFile(file, 'host://example.com');
    expect(await fsp.readFile(file, 'utf8')).toBe('host://example.com');
    expect((await fsp.readdir(dir)).some((name) => name.endsWith('.tmp'))).toBe(false);
  });

  it('端口归属描述包含 owner 与端口', () => {
    const info = { pid: 12345, port: 19994, owner: 'vscode' as const, startedAt: 0 };
    expect(describeInstanceResolution({ kind: 'self', info, status: { open: true, jproxy: true } })).toContain('编辑器扩展');
    expect(describeInstanceResolution({ kind: 'foreign', port: 19995, status: { open: true, jproxy: false } })).toContain('19995');
  });

  it('归属描述展示 app/工作区，并区分多个代码工具', () => {
    const info = {
      pid: 12345, port: 19996, owner: 'vscode' as const, startedAt: 0,
      app: 'CodeBuddy', workspace: 'jproxy', host: 'devbox'
    };
    const text = describeInstanceResolution({ kind: 'self', info, status: { open: true, jproxy: true } });
    expect(text).toContain('CodeBuddy');
    expect(text).toContain('jproxy');
    expect(text).toContain('devbox');
  });

  it('foreign-jproxy 有归属信息时展示实际归属', () => {
    const info = { pid: 12345, port: 19997, owner: 'cli' as const, startedAt: 0, app: 'CLI' };
    const text = describeInstanceResolution({ kind: 'foreign-jproxy', port: 9981, info, status: { open: true, jproxy: true } });
    expect(text).toContain('CLI');
    expect(text).toContain('19997');
    expect(text).toContain('9981');
  });

  it('localInstanceIdentity 填充默认 host 与 owner', () => {
    const id = localInstanceIdentity('cli');
    expect(id.owner).toBe('cli');
    expect(id.app).toContain(PRODUCT_NAME);
    expect(typeof id.host).toBe('string');
    expect(id.host!.length).toBeGreaterThan(0);
  });

  it('releaseInstance 清理已死的 legacy pid 文件', async () => {
    const deadPid = 2147483640;
    await writePid(deadPid);
    expect(readPid()).toBe(deadPid);
    await releaseInstance(deadPid);
    expect(readPid()).toBeUndefined();
  });

  it('atomicWriteFile 写入失败时清理临时文件', async () => {
    const dir = path.join(temp, '.jproxy');
    const target = path.join(dir, 'asdir');
    await fsp.mkdir(target); // rename 到已存在的目录会失败
    await expect(atomicWriteFile(target, 'x')).rejects.toThrow();
    expect((await fsp.readdir(dir)).some((name) => name.endsWith('.tmp'))).toBe(false);
  });

  it('saveRules 双文件写入失败时回滚 rules', async () => {
    const dir = path.join(temp, '.jproxy');
    const rulesFile = path.join(dir, 'rules.txt');
    const valuesFile = path.join(dir, 'values.json');
    await fsp.writeFile(rulesFile, 'original');
    await fsp.mkdir(valuesFile); // 让 values 写入失败
    await expect(saveRules('changed', { a: 'b' }, { rulesFile, valuesFile })).rejects.toThrow();
    expect(await fsp.readFile(rulesFile, 'utf8')).toBe('original');
  });

  it('loadRules 只读：规则文件缺失时返回内存默认模板但绝不写盘', async () => {
    const dir = path.join(temp, '.jproxy');
    const paths = { rulesFile: path.join(dir, 'rules.txt'), valuesFile: path.join(dir, 'values.json') };
    const stored = await loadRules(paths);
    expect(isDefaultRules(stored.raw)).toBe(true);
    // 关键：读取后不应创建任何文件（更新后重置的根因）
    await expect(fsp.access(paths.rulesFile)).rejects.toThrow();
    await expect(fsp.access(paths.valuesFile)).rejects.toThrow();
  });

  it('loadRules 不覆盖已有 values：规则文件缺失时保留值块', async () => {
    const dir = path.join(temp, '.jproxy');
    const paths = { rulesFile: path.join(dir, 'rules.txt'), valuesFile: path.join(dir, 'values.json') };
    await fsp.writeFile(paths.valuesFile, '{"token":"keep-me"}');
    const stored = await loadRules(paths);
    expect(stored.values).toEqual({ token: 'keep-me' });
    expect(await fsp.readFile(paths.valuesFile, 'utf8')).toBe('{"token":"keep-me"}');
  });

  it('resolveRulesPaths 以 config.json 为统一来源', async () => {
    // os.homedir() 在 Node 24/Windows 下运行时不跟随 HOME 变更，这里用真实 configPath 做备份/恢复。
    const configFile = configPath();
    const original = await fsp.readFile(configFile, 'utf8').catch(() => undefined);
    const rulesFile = path.join(temp, 'custom-rules.txt');
    const valuesFile = path.join(temp, 'custom-values.json');
    try {
      await fsp.writeFile(configFile, JSON.stringify({ rulesFile, valuesFile }));
      expect(await resolveRulesPaths()).toEqual({ rulesFile, valuesFile });
    } finally {
      if (original === undefined) await fsp.unlink(configFile).catch(() => undefined);
      else await fsp.writeFile(configFile, original);
    }
    // 显式路径优先
    const explicit = { rulesFile: path.join(temp, 'explicit.txt') };
    expect((await resolveRulesPaths(explicit)).rulesFile).toBe(explicit.rulesFile);
  });

  it('initializeRules 只创建缺失文件，已有内容保持不变', async () => {
    const dir = path.join(temp, '.jproxy');
    const paths = { rulesFile: path.join(dir, 'rules.txt'), valuesFile: path.join(dir, 'values.json') };
    const result = await initializeRules(paths);
    expect(result.created).toBe(true);
    expect(await fsp.readFile(paths.rulesFile, 'utf8')).toBe('');
    expect(await fsp.readFile(paths.valuesFile, 'utf8')).toBe('{}');
    // 再次初始化且不覆盖用户已写入的内容
    await fsp.writeFile(paths.rulesFile, 'user rules');
    const second = await initializeRules(paths);
    expect(second.created).toBe(false);
    expect(await fsp.readFile(paths.rulesFile, 'utf8')).toBe('user rules');
  });

  it('migrateLegacyRules 仅在目标为空/默认模板时迁移旧规则', async () => {
    const dir = path.join(temp, '.jproxy');
    const target = { rulesFile: path.join(dir, 'rules.txt'), valuesFile: path.join(dir, 'values.json') };
    const legacy = {
      rulesFile: path.join(temp, 'legacy-rules.txt'),
      valuesFile: path.join(temp, 'legacy-values.json')
    };
    await fsp.writeFile(legacy.rulesFile, 'legacy.example.com  statusCode://418');
    await fsp.writeFile(legacy.valuesFile, '{"token":"migrated"}');

    const migrated = await migrateLegacyRules(target, [legacy]);
    expect(migrated?.rulesFile).toBe(legacy.rulesFile);
    expect(await fsp.readFile(target.rulesFile, 'utf8')).toBe('legacy.example.com  statusCode://418');
    expect(JSON.parse(await fsp.readFile(target.valuesFile, 'utf8'))).toEqual({ token: 'migrated' });
    // 旧文件保留，避免误删
    await expect(fsp.access(legacy.rulesFile)).resolves.toBeUndefined();

    // 目标已有真实规则时不再迁移，不被旧文件覆盖
    await fsp.writeFile(legacy.rulesFile, 'another.example.com  statusCode://200');
    const skipped = await migrateLegacyRules(target, [legacy]);
    expect(skipped).toBeUndefined();
    expect(await fsp.readFile(target.rulesFile, 'utf8')).toBe('legacy.example.com  statusCode://418');
  });

  it('migrateLegacyRules 忽略默认模板与同路径，不制造假迁移', async () => {
    const dir = path.join(temp, '.jproxy');
    const target = { rulesFile: path.join(dir, 'rules.txt'), valuesFile: path.join(dir, 'values.json') };
    const legacy = { rulesFile: path.join(temp, 'legacy-rules.txt') };
    await fsp.writeFile(legacy.rulesFile, defaultRulesComment('zh-CN'));
    expect(await migrateLegacyRules(target, [legacy])).toBeUndefined();
    expect(await migrateLegacyRules(target, [{ rulesFile: target.rulesFile }])).toBeUndefined();
  });
});

describe('端口占用探测与归属识别', () => {
  const servers: http.Server[] = [];
  let temp: string;
  let originalHome: string | undefined;
  let originalUserProfile: string | undefined;

  beforeEach(async () => {
    originalHome = process.env.HOME;
    originalUserProfile = process.env.USERPROFILE;
    temp = await fsp.mkdtemp(path.join(os.tmpdir(), 'jproxy-probe-'));
    process.env.HOME = temp;
    process.env.USERPROFILE = temp;
    await fsp.mkdir(path.join(temp, '.jproxy'), { recursive: true });
  });

  afterEach(async () => {
    await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    if (originalUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = originalUserProfile;
    await fsp.rm(temp, { recursive: true, force: true });
  });

  // 默认绑定随机临时端口；需要精确端口时显式传入（Linux 不会像 Windows 那样连号分配）。
  const listen = (handler: http.RequestListener, port = 0): Promise<number> =>
    new Promise((resolve, reject) => {
      const server = http.createServer(handler);
      servers.push(server);
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => {
        server.off('error', reject);
        resolve((server.address() as AddressInfo).port);
      });
    });

  it('空闲端口被识别为 free', async () => {
    const port = await listen((_req, res) => res.end());
    const occupied = await probePort(port);
    expect(occupied.open).toBe(true);
    await new Promise<void>((resolve) => servers.pop()!.close(() => resolve()));
    expect((await probePort(port)).open).toBe(false);
    const result = await resolveInstance(port);
    expect(result.kind).toBe('free');
  });

  it('非 jProxy 服务占用被识别为 foreign 并给出明确端口', async () => {
    const port = await listen((_req, res) => { res.writeHead(200); res.end('not jproxy'); });
    const result = await resolveInstance(port);
    expect(result.kind).toBe('foreign');
    expect(describeInstanceResolution(result)).toContain(String(port));
    expect(describeInstanceResolution(result)).toContain('其他进程');
  });

  it('有归属文件的 jProxy 实例被识别为 self', async () => {
    const port = await listen((req, res) => {
      if (req.url === '/api/status') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ product: PRODUCT_NAME, captures: 0, pid: process.pid }));
      } else {
        res.writeHead(404);
        res.end();
      }
    });
    await writeInstance({ pid: process.pid, port, owner: 'cli', startedAt: Date.now() });
    const result = await resolveInstance(port);
    expect(result.kind).toBe('self');
    if (result.kind === 'self') expect(result.info.owner).toBe('cli');
  });

  it('实例锁已过期但 /api/status 仍存活时识别为 self 并修复锁', async () => {
    const port = await listen((req, res) => {
      if (req.url === '/api/status') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          product: PRODUCT_NAME,
          captures: 0,
          pid: process.pid,
          port,
          owner: 'cli',
          app: 'jproxy CLI (devbox)',
          host: 'devbox',
          rulesFile: path.join(temp, 'rules.txt')
        }));
      } else {
        res.writeHead(404);
        res.end();
      }
    });
    await writeInstance({ pid: 2147483640, port, owner: 'cli', startedAt: 1 });
    const result = await resolveInstance(port);
    expect(result.kind).toBe('self');
    if (result.kind === 'self') {
      expect(result.info.pid).toBe(process.pid);
      expect(result.info.app).toBe('jproxy CLI (devbox)');
      expect(result.info.rulesFile).toBe(path.join(temp, 'rules.txt'));
      expect(describeInstanceResolution(result)).toContain(String(process.pid));
      expect(describeInstanceResolution(result)).not.toContain('不一致');
    }
    expect(await readInstance()).toMatchObject({ pid: process.pid, port, owner: 'cli', startedAt: 0 });
  });

  it('旧版 status 无自报身份且锁已过期时不误报端口不一致', async () => {
    const port = await listen((req, res) => {
      if (req.url === '/api/status') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ product: PRODUCT_NAME, captures: 0 }));
      } else {
        res.writeHead(404);
        res.end();
      }
    });
    await writeInstance({ pid: 2147483640, port, owner: 'cli', startedAt: 1 });
    const result = await resolveInstance(port);
    expect(result.kind).toBe('foreign-jproxy');
    const text = describeInstanceResolution(result);
    expect(text).toContain('2147483640');
    expect(text).not.toContain('与请求端口');
  });

  it('候选端口序列确定且覆盖默认回退区间', () => {
    expect(candidatePorts(9981)).toEqual(Array.from({ length: PORT_FALLBACK_ATTEMPTS }, (_, i) => 9981 + i));
    expect(candidatePorts(65530)).toEqual([65530, 65531, 65532, 65533, 65534, 65535]);
    expect(candidatePorts(0)).toEqual([0]);
    expect(candidatePorts(-1)).toEqual([]);
  });

  it('配置端口被非 jProxy 进程占用时按确定性序列后移', async () => {
    const occupied = await listen((_req, res) => { res.writeHead(200); res.end('other'); });
    const [first, second] = await Promise.all([resolveStartPort(occupied), resolveStartPort(occupied)]);
    expect(first.port).toBeGreaterThan(occupied);
    expect(first.port).toBeLessThanOrEqual(occupied + PORT_FALLBACK_ATTEMPTS);
    expect(second.port).toBe(first.port);
    expect((await probePort(first.port)).open).toBe(false);
    expect(isPortInUseError({ code: 'EADDRINUSE' })).toBe(true);
    expect(isPortInUseError(new Error('other'))).toBe(false);
  });

  it('回退端口上已有 jProxy 实例时返回 existing 并带上管理令牌', async () => {
    const occupied = await listen((_req, res) => { res.writeHead(200); res.end('other'); });
    const instancePort = occupied + 1;
    if ((await probePort(instancePort)).open) return; // 端口恰被系统占用时跳过
    let jproxy: number;
    try {
      jproxy = await listen((req, res) => {
        if (req.url === '/api/status') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({
            product: PRODUCT_NAME,
            captures: 0,
            pid: process.pid,
            owner: 'cli',
            rulesFile: path.join(temp, 'rules.txt')
          }));
        } else {
          res.writeHead(404);
          res.end();
        }
      }, instancePort);
    } catch (err) {
      if (isPortInUseError(err)) return; // 探测与绑定之间被抢占时同样跳过
      throw err;
    }
    expect(jproxy).toBe(instancePort);
    await writeInstance({ pid: process.pid, port: instancePort, owner: 'cli', startedAt: 123, manageToken: 'secret-token' });
    const result = await resolveStartPort(occupied);
    expect(result.port).toBe(instancePort);
    expect(result.existing).toMatchObject({ pid: process.pid, port: instancePort, manageToken: 'secret-token' });
  });

  it('instanceInfoFromStatus 仅在锁匹配时补回管理令牌', () => {
    const status = {
      open: true,
      jproxy: true,
      pid: process.pid,
      info: { pid: process.pid, port: 9982, owner: 'cli' as const, startedAt: 0, app: 'jproxy CLI' }
    };
    expect(instanceInfoFromStatus(9982, status, { pid: process.pid, port: 9982, owner: 'cli', startedAt: 42, manageToken: 'tok' }))
      .toMatchObject({ pid: process.pid, port: 9982, startedAt: 42, manageToken: 'tok' });
    expect(instanceInfoFromStatus(9982, status, { pid: 999999, port: 9982, owner: 'cli', startedAt: 42, manageToken: 'tok' }))
      .not.toHaveProperty('manageToken');
    expect(instanceInfoFromStatus(9982, { open: true, jproxy: true })).toBeUndefined();
  });
});

describe('规则文件监听', () => {
  let temp: string;
  let unwatch: (() => void) | undefined;

  beforeEach(async () => {
    temp = await fsp.mkdtemp(path.join(os.tmpdir(), 'jproxy-watch-'));
  });

  afterEach(async () => {
    unwatch?.();
    unwatch = undefined;
    await fsp.rm(temp, { recursive: true, force: true });
  });

  it('同时监听同目录的 rules 与 values 两个文件', async () => {
    const rulesFile = path.join(temp, 'rules.txt');
    const valuesFile = path.join(temp, 'values.json');
    await fsp.writeFile(rulesFile, 'r1');
    await fsp.writeFile(valuesFile, '{}');
    let hits = 0;
    unwatch = watchRulesFile([rulesFile, valuesFile], () => { hits += 1; }, 30);
    await new Promise((resolve) => setTimeout(resolve, 100));
    await atomicWriteFile(valuesFile, '{"a":"b"}');
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(hits).toBeGreaterThan(0);
  });
});
