import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import vm from 'node:vm';
import { build } from 'esbuild';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  addRule,
  buildCAInstallCommands,
  buildForwardProxyOptions,
  buildMacProxyProbeCommands,
  buildProxyEnvFallback,
  buildSystemProxyCommands,
  daemonArgs,
  deleteRules,
  denyManagement,
  formatProxyEnvFallback,
  formatRuleList,
  getVersion,
  hasFlag,
  isManageRequest,
  optionValue,
  parseFlags,
  parseMacNetworkServices,
  parseProxyTarget,
  pickMacNetworkService,
  runCLI,
  setRuleEnabled,
  waitForDaemonReady,
  waitForPidAlive,
  waitUntil,
  withOverrides
} from '../src/cli';
import { toHar } from '../src/core/har';

// configDir() is hard-coded to os.homedir()/.jproxy and has no env override, so
// config/rule persistence dispatch is intentionally not exercised here; these
// tests cover pure helpers and side-effect-free command dispatch only.

const requireFromTest = createRequire(import.meta.url);
const packageVersion = (requireFromTest('../package.json') as { version: string }).version;

// captures / analyze / export / mcp 命令经 JProxyApiClient 与 stdio server 触达运行中的实例，
// 这里注入桩客户端，保证测试不依赖真实代理进程。
const aiClient = vi.hoisted(() => ({
  getCaptures: vi.fn(),
  analyze: vi.fn(),
  exportHar: vi.fn()
}));
const mcpServer = vi.hoisted(() => ({ runMcpServer: vi.fn() }));

vi.mock('../src/ai/client', () => ({
  JProxyApiError: class JProxyApiError extends Error {},
  JProxyApiClient: class MockJProxyApiClient {
    getCaptures(...args: unknown[]): Promise<unknown> {
      return aiClient.getCaptures(...args);
    }
    analyze(...args: unknown[]): Promise<unknown> {
      return aiClient.analyze(...args);
    }
    exportHar(...args: unknown[]): Promise<unknown> {
      return aiClient.exportHar(...args);
    }
  }
}));
vi.mock('../src/ai/mcp', () => ({ runMcpServer: mcpServer.runMcpServer }));

// status / stop / rule 命令依赖实例文件、pid 与规则文件持久化；统一打桩，
// 避免测试触碰真实的 ~/.jproxy 目录或系统进程表。
const coreConfig = vi.hoisted(() => ({
  isProcessAlive: vi.fn(),
  loadConfig: vi.fn(),
  loadRules: vi.fn(),
  initializeRules: vi.fn(),
  resolveRulesPaths: vi.fn(),
  pidPath: vi.fn(),
  readPid: vi.fn(),
  removePid: vi.fn(),
  atomicWriteFile: vi.fn(),
  saveRules: vi.fn(),
  watchRulesFile: vi.fn(),
  writePid: vi.fn()
}));
const coreInstance = vi.hoisted(() => ({
  acquireInstance: vi.fn(),
  describeInstanceResolution: vi.fn(),
  localInstanceIdentity: vi.fn(),
  probePort: vi.fn(),
  readInstance: vi.fn(),
  releaseInstance: vi.fn(),
  requestInstanceStop: vi.fn(),
  resolveStartPort: vi.fn(),
  isPortInUseError: vi.fn()
}));

vi.mock('../src/core/config', () => ({
  configDir: () => path.join(tmpdir(), '.jproxy'),
  isProcessAlive: coreConfig.isProcessAlive,
  loadConfig: coreConfig.loadConfig,
  loadRules: coreConfig.loadRules,
  initializeRules: coreConfig.initializeRules,
  resolveRulesPaths: coreConfig.resolveRulesPaths,
  pidPath: coreConfig.pidPath,
  readPid: coreConfig.readPid,
  removePid: coreConfig.removePid,
  atomicWriteFile: coreConfig.atomicWriteFile,
  saveRules: coreConfig.saveRules,
  watchRulesFile: coreConfig.watchRulesFile,
  writePid: coreConfig.writePid
}));
vi.mock('../src/core/instance', () => ({
  acquireInstance: coreInstance.acquireInstance,
  describeInstanceResolution: coreInstance.describeInstanceResolution,
  localInstanceIdentity: coreInstance.localInstanceIdentity,
  probePort: coreInstance.probePort,
  readInstance: coreInstance.readInstance,
  releaseInstance: coreInstance.releaseInstance,
  requestInstanceStop: coreInstance.requestInstanceStop,
  resolveStartPort: coreInstance.resolveStartPort,
  isPortInUseError: coreInstance.isPortInUseError
}));

describe('version source', () => {
  it('CLI, HAR, and package.json share one version', () => {
    expect(getVersion()).toBe(packageVersion);
    const har = JSON.parse(toHar([])) as { log: { creator: { version: string } } };
    expect(har.log.creator.version).toBe(packageVersion);
  });
});

describe('system proxy helpers', () => {
  it('parses proxy targets', () => {
    expect(parseProxyTarget(undefined)).toEqual({ host: '127.0.0.1', port: 0 });
    expect(parseProxyTarget('0')).toEqual({ host: '127.0.0.1', port: 0 });
    expect(parseProxyTarget('example.com:1234')).toEqual({ host: 'example.com', port: 1234 });
    expect(parseProxyTarget('http://127.0.0.1')).toEqual({ host: '127.0.0.1', port: 9981 });
  });

  it('detects an enabled macOS service instead of hardcoding Wi-Fi', () => {
    const listing = [
      'An asterisk (*) denotes that a network service is disabled.',
      'Ethernet',
      '* Bluetooth PAN',
      'Wi-Fi'
    ].join('\n');
    expect(parseMacNetworkServices(listing)).toEqual(['Ethernet', 'Wi-Fi']);
    expect(buildMacProxyProbeCommands(['Ethernet'])).toEqual([
      ['networksetup', ['-getwebproxy', 'Ethernet']]
    ]);
    expect(pickMacNetworkService(listing, { Ethernet: 'Enabled: No', 'Wi-Fi': 'Enabled: Yes' })).toBe('Wi-Fi');
    expect(pickMacNetworkService(listing, {})).toBe('Ethernet');
    expect(pickMacNetworkService('', {})).toBe('Wi-Fi');
  });

  it('builds platform commands without executing them', () => {
    const mac = buildSystemProxyCommands('darwin', '127.0.0.1', 9981, { service: 'USB Ethernet' });
    expect(mac[0]).toEqual(['networksetup', ['-setwebproxy', 'USB Ethernet', '127.0.0.1', '9981']]);
    expect(mac.some(([, args]) => args.includes('Wi-Fi'))).toBe(false);

    const linux = buildSystemProxyCommands('linux', '127.0.0.1', 9981);
    expect(linux[0]).toEqual(['gsettings', ['set', 'org.gnome.system.proxy', 'mode', 'manual']]);
    expect(linux).toContainEqual(['gsettings', ['set', 'org.gnome.system.proxy.http', 'port', '9981']]);

    const windows = buildSystemProxyCommands('win32', '127.0.0.1', 0);
    expect(windows[0][1]).toContain('0');
  });

  it('keeps no_proxy when falling back to environment variables', () => {
    const fallback = buildProxyEnvFallback('127.0.0.1', 9981, { no_proxy: 'example.com' });
    expect(fallback.http_proxy).toBe('http://127.0.0.1:9981');
    expect(fallback.HTTPS_PROXY).toBe('http://127.0.0.1:9981');
    expect(fallback.no_proxy).toBe('example.com');
    expect(formatProxyEnvFallback({ http_proxy: 'http://a:b' })).toBe("export http_proxy='http://a:b'");
  });
});

describe('CA command helpers', () => {
  it('builds explicit trust-store commands per platform', () => {
    expect(buildCAInstallCommands('darwin', '/tmp/ca.pem')[0]).toEqual({
      command: 'sudo',
      args: ['-n', 'security', 'add-trusted-cert', '-d', '-r', 'trustRoot', '-k', '/Library/Keychains/System.keychain', '/tmp/ca.pem'],
      requiresPrivilege: true
    });
    expect(buildCAInstallCommands('win32', 'C:\\ca.pem')[0].command).toBe('certutil');
    const linux = buildCAInstallCommands('linux', '/tmp/ca.pem');
    expect(linux[0].command).toBe('sudo');
    expect(linux[0].args).toContain('/usr/local/share/ca-certificates/jproxy.crt');
    expect(linux[1].args).toContain('update-ca-certificates');
    expect(() => buildCAInstallCommands('freebsd' as NodeJS.Platform, '/tmp/ca.pem')).toThrow(/not supported/);
  });
});

describe('rule mutation helpers', () => {
  const raw = '# header\nexample.com statusCode://418\n!blocked.com statusCode://403\n```mock\nhello\n```\n';

  it('lists parsed rules with ids and states', () => {
    const list = formatRuleList(raw);
    expect(list).toContain('default-1\t[on]\texample.com');
    expect(list).toContain('default-2\t[off]\tblocked.com');
  });

  it('adds, enables, disables, and deletes by id or pattern', () => {
    const added = addRule(raw, 'new.example.com statusCode://200');
    expect(added).toContain('new.example.com statusCode://200');

    const enabled = setRuleEnabled(raw, 'default-2', true);
    expect(enabled.changed).toBe(1);
    expect(enabled.raw).toContain('\nblocked.com statusCode://403');

    const disabled = setRuleEnabled(raw, 'example.com', false);
    expect(disabled.changed).toBe(1);
    expect(disabled.raw).toContain('\n!example.com statusCode://418');

    const deleted = deleteRules(raw, 'default-2');
    expect(deleted.changed).toBe(1);
    expect(deleted.raw).not.toContain('blocked.com');
    expect(deleted.raw).toContain('```mock');
  });

  it('删除前面的规则后，后续规则 id 保持固定', () => {
    const three = 'a.com statusCode://200\nb.com statusCode://201\nc.com statusCode://202\n';
    expect(formatRuleList(three)).toContain('default-3\t[on]\tc.com');
    const afterDelete = deleteRules(three, 'default-1');
    expect(formatRuleList(afterDelete.raw)).toContain('default-3\t[on]\tc.com');
    expect(formatRuleList(afterDelete.raw)).not.toContain('default-2\t[on]\tc.com');
    // 稳定 id 仍可直接用于 enable/disable
    expect(setRuleEnabled(afterDelete.raw, 'default-3', false).changed).toBe(1);
    // 再次删除不会改变剩余规则 id
    const twice = deleteRules(afterDelete.raw, 'default-2');
    expect(formatRuleList(twice.raw)).toContain('default-3\t[on]\tc.com');
  });

  it('rejects empty additions and unknown selectors', () => {
    expect(() => addRule(raw, '  ')).toThrow(/must not be empty/);
    expect(setRuleEnabled(raw, 'missing.example', true).changed).toBe(0);
  });
});

describe('lifecycle wait helpers', () => {
  it('waits until a predicate succeeds with injected delays', async () => {
    const delays: number[] = [];
    let calls = 0;
    const ok = await waitUntil(() => ++calls === 3, 5, 10, async (ms) => { delays.push(ms); });
    expect(ok).toBe(true);
    expect(calls).toBe(3);
    expect(delays).toEqual([10, 10]);
  });

  it('confirms a spawned pid is alive without checking the real process table', async () => {
    await expect(waitForPidAlive(4321, () => true, 1, 0, async () => {})).resolves.toBe(true);
    await expect(waitForPidAlive(4321, () => false, 2, 0, async () => {})).resolves.toBe(false);
    await expect(waitForPidAlive(undefined, () => true, 1, 0, async () => {})).resolves.toBe(false);
  });
});

describe('h2c listener flag', () => {
  it('parses --h2-port in separated and inline forms', () => {
    expect(parseFlags(['--h2-port', '9090']).h2Port).toBe(9090);
    expect(parseFlags(['--h2-port=9091']).h2Port).toBe(9091);
    expect(parseFlags([]).h2Port).toBeUndefined();
  });

  it('passes --h2-port through daemon args', () => {
    expect(daemonArgs(parseFlags(['--h2-port', '9090']))).toEqual(['start', '--h2-port', '9090']);
    expect(daemonArgs(parseFlags([]))).not.toContain('--h2-port');
  });

  it('passes --h2-port into ForwardProxy options', () => {
    const config = { port: 9981, mitm: true };
    expect(buildForwardProxyOptions(config, parseFlags(['--h2-port', '9090']), '', {}).h2Port).toBe(9090);
    expect(buildForwardProxyOptions(config, parseFlags([]), '', {}).h2Port).toBeUndefined();
  });

  it('拒绝 NaN / 越界的端口参数', () => {
    expect(() => parseFlags(['--h2-port=abc'])).toThrow(/invalid --h2-port/);
    expect(() => parseFlags(['--port', '70000'])).toThrow(/invalid --port/);
    expect(() => parseFlags(['--socks-port'])).toThrow(/invalid --socks-port/);
    expect(parseFlags(['--port=0', '--h2-port=0'])).toMatchObject({ port: 0, h2Port: 0 });
  });

  it('documents --h2-port in help', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await runCLI(['help']);
      expect(log.mock.calls.flat().join('\n')).toContain('--h2-port');
    } finally {
      log.mockRestore();
    }
  });
});

describe('side-effect-free CLI dispatch', () => {
  it('prints the shared version for --version and -v', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await runCLI(['--version']);
      await runCLI(['-v']);
      expect(log).toHaveBeenNthCalledWith(1, packageVersion);
      expect(log).toHaveBeenNthCalledWith(2, packageVersion);
    } finally {
      log.mockRestore();
    }
  });

  it('prints help that matches implemented subcommands', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await runCLI(['help']);
      const text = log.mock.calls.flat().join('\n');
      expect(text).toContain('jproxy ca status');
      expect(text).toContain('jproxy rule enable|disable <id-or-pattern>');
      expect(text).toContain('jproxy --version | -v');
    } finally {
      log.mockRestore();
    }
  });

  it('rejects bad subcommands before touching config files', async () => {
    await expect(runCLI(['ca', 'nope'])).rejects.toThrow(/unknown ca subcommand/);
    await expect(runCLI(['rule', 'nope'])).rejects.toThrow(/unknown rule subcommand/);
    await expect(runCLI(['rule', 'add'])).rejects.toThrow(/rule add requires text/);
    await expect(runCLI(['bogus'])).rejects.toThrow(/unknown command/);
  });
});

describe('后台启动就绪判定', () => {
  it('进程存活但实例/端口未就绪时不报告成功', async () => {
    const noDelay = async () => undefined;
    expect(await waitForDaemonReady(4321, async () => undefined, async () => ({ open: false, jproxy: false }), 2, 0, noDelay)).toBe(false);
    expect(
      await waitForDaemonReady(
        4321,
        async () => ({ pid: 9999, port: 9981 }),
        async () => ({ open: true, jproxy: true, pid: 9999 }),
        2,
        0,
        noDelay
      )
    ).toBe(false);
    expect(
      await waitForDaemonReady(
        4321,
        async () => ({ pid: 4321, port: 9981 }),
        async () => ({ open: true, jproxy: false }),
        2,
        0,
        noDelay
      )
    ).toBe(false);
  });

  it('实例文件与 jproxy 状态接口均就绪后返回成功', async () => {
    expect(
      await waitForDaemonReady(
        4321,
        async () => ({ pid: 4321, port: 9981 }),
        async () => ({ open: true, jproxy: true, pid: 4321 }),
        2,
        0,
        async () => undefined
      )
    ).toBe(true);
  });

  it('readInfo 抛错时视为未就绪继续等待而不是中断', async () => {
    const probe = vi.fn(async () => ({ open: true, jproxy: true }));
    expect(
      await waitForDaemonReady(
        4321,
        async () => {
          throw new Error('transient read failure');
        },
        probe,
        2,
        0,
        async () => undefined
      )
    ).toBe(false);
    expect(probe).not.toHaveBeenCalled();
  });
});

describe('getVersion 在 CJS bundle 中可加载', () => {
  it('esbuild 转 CJS 后模块顶层不再因 import.meta 为空而抛错', async () => {
    const result = await build({
      entryPoints: [new URL('../src/core/har.ts', import.meta.url).pathname],
      bundle: false,
      format: 'cjs',
      platform: 'node',
      target: 'node18',
      write: false,
      logLevel: 'silent'
    });
    const code = result.outputFiles![0].text;
    const module = { exports: {} as { getVersion?: () => string } };
    // Point the fake bundle location at the real repo's dist/ so the module resolves
    // dist/../package.json (the library version) exactly like the shipped bundle does;
    // a synthetic path would only exercise the FALLBACK_VERSION branch.
    const fakeDistDir = new URL('../dist', import.meta.url).pathname;
    // 未打包的 har.cjs 会 require('./capture-body')；此用例只验证模块顶层求值不依赖 import.meta，
    // 因此给新增的同源文件提供最小桩件即可，无需加载 TS 源码或 dist 产物。
    const requireFromHar = ((id: string) =>
      id === './capture-body'
        ? { decodeCaptureBody: () => undefined, decodeCaptureBodyAsync: async () => undefined }
        : requireFromTest(id)) as NodeRequire;
    expect(() =>
      vm.runInNewContext(code, {
        module,
        exports: module.exports,
        require: requireFromHar,
        __filename: `${fakeDistDir}jproxy.cjs`,
        __dirname: fakeDistDir,
        process,
        console,
        Buffer,
        URL
      })
    ).not.toThrow();
    expect(module.exports.getVersion!()).toBe(getVersion());
  });
});

describe('management guard and flags', () => {
  it('denies non-loopback management requests with 403 and closes the connection', () => {
    const resume = vi.fn();
    const req = { resume } as unknown as IncomingMessage;
    const writeHead = vi.fn();
    const end = vi.fn();
    const res = { writeHead, end } as unknown as ServerResponse;
    denyManagement(req, res);
    expect(resume).toHaveBeenCalledOnce();
    expect(writeHead).toHaveBeenCalledWith(403, {
      'content-type': 'text/plain; charset=utf-8',
      'content-length': String(Buffer.from('jProxy management is loopback-only\n').length),
      connection: 'close'
    });
    expect(end).toHaveBeenCalledWith(Buffer.from('jProxy management is loopback-only\n'));
  });

  it('parses all supported flags and forwards them to daemon args', () => {
    const flags = parseFlags([
      '--port', '9981', '--manage-port=9982', '--socks-port', '1080',
      '--host=127.0.0.1', '--ca-dir', '/tmp/ca', '--no-mitm', '--daemon', '--open', '--unknown'
    ]);
    expect(flags).toEqual({
      port: 9981, managePort: 9982, socksPort: 1080,
      host: '127.0.0.1', caDir: '/tmp/ca', mitm: false, daemon: true, open: true
    });
    expect(daemonArgs(flags)).toEqual([
      'start', '--port', '9981', '--manage-port', '9982', '--socks-port', '1080',
      '--host', '127.0.0.1', '--no-mitm', '--ca-dir', '/tmp/ca'
    ]);
  });

  it('builds off commands for every platform', () => {
    expect(buildSystemProxyCommands('darwin', '127.0.0.1', 0)).toEqual([
      ['networksetup', ['-setwebproxystate', 'Wi-Fi', 'off']],
      ['networksetup', ['-setsecurewebproxystate', 'Wi-Fi', 'off']]
    ]);
    expect(buildSystemProxyCommands('win32', '127.0.0.1', 0)[0][1]).toContain('0');
    expect(buildSystemProxyCommands('linux', '127.0.0.1', 0)).toEqual([
      ['gsettings', ['set', 'org.gnome.system.proxy', 'mode', 'none']]
    ]);
  });

  it('builds on commands with host and port for every platform', () => {
    const darwin = buildSystemProxyCommands('darwin', '127.0.0.1', 8080, { service: 'Ethernet' });
    expect(darwin).toHaveLength(4);
    expect(darwin[0]).toEqual(['networksetup', ['-setwebproxy', 'Ethernet', '127.0.0.1', '8080']]);
    expect(darwin[3]).toEqual(['networksetup', ['-setsecurewebproxystate', 'Ethernet', 'on']]);
    const win = buildSystemProxyCommands('win32', '10.0.0.2', 3128);
    expect(win).toHaveLength(2);
    expect(win[0][1]).toContain('ProxyEnable');
    expect(win[1][1]).toContain('10.0.0.2:3128');
    const linux = buildSystemProxyCommands('linux', '127.0.0.1', 8080);
    expect(linux).toHaveLength(5);
    expect(linux[0]).toEqual(['gsettings', ['set', 'org.gnome.system.proxy', 'mode', 'manual']]);
    expect(linux[1]).toEqual(['gsettings', ['set', 'org.gnome.system.proxy.http', 'host', '127.0.0.1']]);
  });

  it('treats malformed request URLs as proxy requests', () => {
    const reqWithUrl = (url: string) => ({ url }) as IncomingMessage;
    expect(isManageRequest(reqWithUrl('http://['), 9981)).toBe(false);
    expect(isManageRequest(reqWithUrl('//['), 9981)).toBe(false);
  });

  it('prints CA paths and install hints for --ca-dir without touching files', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await runCLI(['ca', 'status', '--ca-dir', '/tmp/jproxy-ca-test']);
      const status = log.mock.calls.flat().join('\n');
      expect(status).toContain('CA dir:      /tmp/jproxy-ca-test');
      expect(status).toContain('/tmp/jproxy-ca-test/ca.cert.pem');
      log.mockClear();
      await runCLI(['ca', 'hint', '--ca-dir', '/tmp/jproxy-ca-test']);
      expect(log.mock.calls.flat().join('\n')).toContain('/tmp/jproxy-ca-test/ca.cert.pem');
    } finally {
      log.mockRestore();
    }
  });
});

describe('AI 消费命令（captures / analyze / export / mcp）', () => {
  const sampleItems = [
    { method: 'GET', statusCode: 200, host: 'example.com', path: '/a', timing: { duration: 12 } },
    { method: 'POST', statusCode: 500, host: 'api.test.cn', path: '/b', timing: { duration: 340 } }
  ];

  beforeEach(() => {
    aiClient.getCaptures.mockReset();
    aiClient.analyze.mockReset();
    aiClient.exportHar.mockReset();
    mcpServer.runMcpServer.mockReset();
  });

  it('解析 --name value 与 --name=value，且不把 flag 当作值', () => {
    expect(optionValue(['--limit', '10'], '--limit')).toBe('10');
    expect(optionValue(['--limit=99'], '--limit')).toBe('99');
    expect(optionValue(['--limit', '--json'], '--limit')).toBeUndefined();
    expect(optionValue(['--q=token'], '--q')).toBe('token');
    expect(optionValue([], '--limit')).toBeUndefined();
    expect(hasFlag(['--json'], '--json')).toBe(true);
    expect(hasFlag(['--redact=true'], '--redact')).toBe(true);
    expect(hasFlag(['--json'], '--redact')).toBe(false);
  });

  it('captures 输出摘要表格，--limit 越界回退、--json 输出原始结构', async () => {
    aiClient.getCaptures.mockResolvedValue({ total: 2, items: sampleItems });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await runCLI(['captures', '--limit', '9999', '--q', 'example']);
      expect(aiClient.getCaptures).toHaveBeenCalledWith({ q: 'example', rule: undefined, limit: 500 });
      const text = log.mock.calls.flat().join('\n');
      expect(text).toContain('共 2 条抓包，显示 2 条');
      expect(text).toContain('example.com/a');
      expect(text).toContain('api.test.cn/b');
      log.mockClear();
      await runCLI(['captures', '--limit', 'abc', '--json']);
      expect(aiClient.getCaptures).toHaveBeenLastCalledWith({ q: undefined, rule: undefined, limit: 50 });
      expect(JSON.parse(log.mock.calls.flat().join(''))).toEqual({ total: 2, items: sampleItems });
    } finally {
      log.mockRestore();
    }
  });

  it('analyze 默认输出脱敏 Markdown，--format json 输出结构，--no-redact 关闭脱敏', async () => {
    aiClient.analyze.mockResolvedValue({ analysis: { byHost: {} }, markdown: '# 抓包分析' });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await runCLI(['analyze', '--top', '5']);
      expect(aiClient.analyze).toHaveBeenCalledWith({ q: undefined, rule: undefined, limit: 500, topN: 5, redact: true });
      expect(log.mock.calls.flat().join('\n')).toContain('# 抓包分析');
      log.mockClear();
      await runCLI(['analyze', '--format', 'json', '--no-redact']);
      expect(aiClient.analyze).toHaveBeenLastCalledWith({ q: undefined, rule: undefined, limit: 500, topN: 10, redact: false });
      expect(JSON.parse(log.mock.calls.flat().join(''))).toEqual({ byHost: {} });
    } finally {
      log.mockRestore();
    }
  });

  it('export 按 --ids 过滤并写入 --out，--redact 时标注脱敏', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'jproxy-cli-'));
    const out = path.join(dir, 'dump.har');
    const har = JSON.stringify({ log: { entries: [{}, {}] } });
    aiClient.exportHar.mockResolvedValue(har);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await runCLI(['export', '--out', out, '--ids', 'a,b', '--redact']);
      expect(aiClient.exportHar).toHaveBeenCalledWith({ q: undefined, rule: undefined, ids: ['a', 'b'], redact: true });
      expect(await readFile(out, 'utf8')).toBe(har);
      const text = log.mock.calls.flat().join('\n');
      expect(text).toContain('已导出 2 条请求');
      expect(text).toContain('（已脱敏）');
    } finally {
      log.mockRestore();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('mcp 子命令转交 stdio server', async () => {
    mcpServer.runMcpServer.mockResolvedValue(undefined);
    await runCLI(['mcp']);
    expect(mcpServer.runMcpServer).toHaveBeenCalledOnce();
  });

  it('export 未指定 --out 时写入当前目录的默认文件名', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'jproxy-cli-default-'));
    aiClient.exportHar.mockResolvedValue(JSON.stringify({ log: { entries: [{}] } }));
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(dir);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await runCLI(['export']);
      const files = await readdir(dir);
      expect(files).toHaveLength(1);
      expect(files[0]).toMatch(/^jproxy-.*\.har$/);
      expect(log.mock.calls.flat().join('\n')).toContain('已导出 1 条请求');
    } finally {
      log.mockRestore();
      cwd.mockRestore();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('withOverrides 配置覆盖', () => {
  it('flags 未提供时保留配置缺省值，提供时逐项覆盖', () => {
    expect(withOverrides({ port: 9981, mitm: true } as never, {})).toEqual({ port: 9981, mitm: true });
    expect(
      withOverrides({ port: 9981, managePort: 1, socksPort: 2, mitm: true } as never, {
        port: 8080,
        managePort: 9090,
        socksPort: 1080,
        mitm: false,
        host: '127.0.0.1'
      })
    ).toEqual({ port: 8080, managePort: 9090, socksPort: 1080, mitm: false, host: '127.0.0.1' });
  });
});

describe('生命周期命令（status / stop）', () => {
  beforeEach(() => {
    coreConfig.isProcessAlive.mockReset();
    coreConfig.loadConfig.mockReset();
    coreConfig.readPid.mockReset();
    coreConfig.removePid.mockReset();
    coreInstance.readInstance.mockReset();
    coreInstance.releaseInstance.mockReset();
    coreInstance.requestInstanceStop.mockReset();
  });

  const spyLog = () => vi.spyOn(console, 'log').mockImplementation(() => {});

  it('status 在无实例且无 pid 文件时报告未运行', async () => {
    coreInstance.readInstance.mockResolvedValue(undefined);
    coreConfig.readPid.mockReturnValue(0);
    const log = spyLog();
    try {
      await runCLI(['status']);
      expect(log.mock.calls.flat().join('\n')).toContain('is not running');
    } finally {
      log.mockRestore();
    }
  });

  it('status 输出实例文件中的 pid、owner 与端口', async () => {
    coreInstance.readInstance.mockResolvedValue({ pid: 4242, port: 9999, owner: 'vscode' });
    coreConfig.isProcessAlive.mockReturnValue(true);
    const log = spyLog();
    try {
      await runCLI(['status']);
      const text = log.mock.calls.flat().join('\n');
      expect(text).toContain('pid=4242');
      expect(text).toContain('owner=vscode');
      expect(text).toContain('http://127.0.0.1:9999/');
    } finally {
      log.mockRestore();
    }
  });

  it('status 在实例缺少端口时回退配置端口，owner 缺失记为 legacy', async () => {
    coreInstance.readInstance.mockResolvedValue({ pid: 4242 });
    coreConfig.isProcessAlive.mockReturnValue(true);
    coreConfig.loadConfig.mockResolvedValue({ port: 9981 });
    const log = spyLog();
    try {
      await runCLI(['status']);
      const text = log.mock.calls.flat().join('\n');
      expect(text).toContain('owner=legacy');
      expect(text).toContain('proxy + console port: 9981');
    } finally {
      log.mockRestore();
    }
  });

  it('stop 在无进程时清理实例文件与 pid', async () => {
    coreInstance.readInstance.mockResolvedValue(undefined);
    coreConfig.readPid.mockReturnValue(0);
    coreConfig.isProcessAlive.mockReturnValue(false);
    const log = spyLog();
    try {
      await runCLI(['stop']);
      expect(coreInstance.releaseInstance).toHaveBeenCalledWith(0);
      expect(coreConfig.removePid).toHaveBeenCalledOnce();
      expect(log.mock.calls.flat().join('\n')).toContain('is not running');
    } finally {
      log.mockRestore();
    }
  });

  it('stop 对 vscode 拥有的实例发停止请求而不是杀进程', async () => {
    const info = { pid: 4242, port: 9999, owner: 'vscode' };
    coreInstance.readInstance.mockResolvedValue(info);
    coreConfig.isProcessAlive.mockReturnValue(true);
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => true as never);
    const log = spyLog();
    try {
      await runCLI(['stop']);
      expect(coreInstance.requestInstanceStop).toHaveBeenCalledWith(info, process.pid);
      expect(kill).not.toHaveBeenCalled();
      expect(log.mock.calls.flat().join('\n')).toContain('stop requested');
    } finally {
      kill.mockRestore();
      log.mockRestore();
    }
  });

  it('stop 对 CLI 拥有的存活进程发送 SIGTERM 并清理', async () => {
    coreInstance.readInstance.mockResolvedValue({ pid: 4242, port: 9999, owner: 'cli' });
    coreConfig.isProcessAlive.mockReturnValue(true);
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => true as never);
    const log = spyLog();
    try {
      await runCLI(['stop']);
      expect(kill).toHaveBeenCalledWith(4242, 'SIGTERM');
      expect(coreInstance.releaseInstance).toHaveBeenCalledWith(4242);
      expect(coreConfig.removePid).toHaveBeenCalledOnce();
      expect(log.mock.calls.flat().join('\n')).toContain('stopped');
    } finally {
      kill.mockRestore();
      log.mockRestore();
    }
  });
});

describe('rule 命令分发（mock 持久化）', () => {
  const raw = '# header\nexample.com statusCode://418\n!blocked.com statusCode://403\n';
  const config = { rulesFile: 'F:/jproxy/rules.json', valuesFile: 'F:/jproxy/values.json' };

  beforeEach(() => {
    coreConfig.loadConfig.mockReset();
    coreConfig.loadRules.mockReset();
    coreConfig.saveRules.mockReset();
    coreConfig.loadConfig.mockResolvedValue(config);
    coreConfig.loadRules.mockResolvedValue({ raw, values: {} });
  });

  const spyLog = () => vi.spyOn(console, 'log').mockImplementation(() => {});

  it('rule 无动作时输出原始规则与 values 路径', async () => {
    const log = spyLog();
    try {
      await runCLI(['rule']);
      const text = log.mock.calls.flat().join('\n');
      expect(text).toContain(`# ${config.rulesFile}`);
      expect(text).toContain('example.com statusCode://418');
      expect(text).toContain(`# values: ${config.valuesFile}`);
    } finally {
      log.mockRestore();
    }
  });

  it('rule --path 只输出规则文件路径', async () => {
    const log = spyLog();
    try {
      await runCLI(['rule', '--path']);
      expect(log.mock.calls.flat().join('\n')).toContain(config.rulesFile);
      expect(coreConfig.loadRules).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
  });

  it('rule list 输出带 id 与状态的规则清单', async () => {
    const log = spyLog();
    try {
      await runCLI(['rule', 'list']);
      const text = log.mock.calls.flat().join('\n');
      expect(text).toContain('default-1');
      expect(text).toContain('example.com');
    } finally {
      log.mockRestore();
    }
  });

  it('rule add 校验后保存新规则', async () => {
    const log = spyLog();
    try {
      await runCLI(['rule', 'add', 'new.example.com', 'statusCode://200']);
      expect(coreConfig.saveRules).toHaveBeenCalledOnce();
      const [saved] = coreConfig.saveRules.mock.calls[0] as [string, Record<string, string>];
      expect(saved).toContain('new.example.com statusCode://200');
      expect(log.mock.calls.flat().join('\n')).toContain('rule added');
    } finally {
      log.mockRestore();
    }
  });

  it('rule enable/disable/delete 变更状态并保存', async () => {
    const log = spyLog();
    try {
      await runCLI(['rule', 'enable', 'default-2']);
      expect(coreConfig.saveRules).toHaveBeenCalledOnce();
      expect(((coreConfig.saveRules.mock.calls[0] as [string])[0])).toContain('\nblocked.com statusCode://403');
      coreConfig.saveRules.mockClear();
      await runCLI(['rule', 'disable', 'example.com']);
      expect(((coreConfig.saveRules.mock.calls[0] as [string])[0])).toContain('\n!example.com statusCode://418');
      coreConfig.saveRules.mockClear();
      await runCLI(['rule', 'delete', 'default-2']);
      expect(((coreConfig.saveRules.mock.calls[0] as [string])[0])).not.toContain('blocked.com');
      expect(log.mock.calls.flat().join('\n')).toContain('rule deleted');
    } finally {
      log.mockRestore();
    }
  });

  it('rule enable 未命中任何规则时报错且不保存', async () => {
    const log = spyLog();
    try {
      await expect(runCLI(['rule', 'enable', 'missing.example'])).rejects.toThrow(/no rule matched/);
      expect(coreConfig.saveRules).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
  });
});
