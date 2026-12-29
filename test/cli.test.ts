import { createRequire } from 'node:module';
import type { IncomingMessage, ServerResponse } from 'node:http';
import vm from 'node:vm';
import { build } from 'esbuild';
import { describe, expect, it, vi } from 'vitest';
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
  isManageRequest,
  parseFlags,
  parseMacNetworkServices,
  parseProxyTarget,
  pickMacNetworkService,
  runCLI,
  setRuleEnabled,
  waitForDaemonReady,
  waitForPidAlive,
  waitUntil
} from '../src/cli';
import { toHar } from '../src/core/har';

// configDir() is hard-coded to os.homedir()/.jproxy and has no env override, so
// config/rule persistence dispatch is intentionally not exercised here; these
// tests cover pure helpers and side-effect-free command dispatch only.

const requireFromTest = createRequire(import.meta.url);
const packageVersion = (requireFromTest('../package.json') as { version: string }).version;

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
