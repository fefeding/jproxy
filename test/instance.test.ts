import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fsp from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { atomicWriteFile, readPid, saveRules, watchRulesFile, writePid } from '../src/core/config';
import { PRODUCT_NAME } from '../src/core/constants';
import {
  acquireInstance,
  describeInstanceResolution,
  localInstanceIdentity,
  probePort,
  readInstance,
  releaseInstance,
  resolveInstance,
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

  const listen = (handler: http.RequestListener): Promise<number> =>
    new Promise((resolve) => {
      const server = http.createServer(handler);
      servers.push(server);
      server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port));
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
