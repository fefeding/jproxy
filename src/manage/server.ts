/**
 * 管理服务器：规则/值读写与校验、抓包查询/详情/删除/导出、插件与操作符参考。
 * 可独立监听，也可由外部 http.Server 分流后调用 handle()（CLI 共享端口模式）。
 * 控制台页面见 ./console。
 * @module manage/server
 */

import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import http from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { caInstallCommand, defaultCADir, ensureCA, installCaCert, isCaTrusted } from '../cert/ca';
import type { ProxyHandle, ProxyRule } from '../types';
import type { RuleEngine } from '../rules/engine';
import { CaptureStore, captureToSummary } from '../core/capture-store';
import { decodeCaptureBodyAsync } from '../core/capture-body';
import { parseCaptureImport } from '../core/capture-import';
import { getPluginDescriptors } from '../plugin/index';
import { getPluginReport, reloadPlugins } from '../plugin/loader';
import { PRODUCT_NAME } from '../core/constants';
import { getOperatorReference, testPattern, validateRules } from '../rules';
import { toHarAsync, getVersion } from '../core/har';
import { consoleHtml, FAVICON_SVG } from './console';

export interface ManageServerOptions {
  port: number;
  host?: string;
  caDir?: string;
  engine: RuleEngine;
  captures: CaptureStore;
  /** 外部导入抓包（HAR / JSON）的独立存储，与实时抓包互不影响 */
  importedCaptures?: CaptureStore;
  onRulesChanged?: (raw: string, values: Record<string, string>) => void | Promise<void>;
  getStatus?: () => Record<string, unknown>;
  /** 要求管理 API 携带本地令牌与 loopback Host（CLI / VS Code 入口启用，库调用默认兼容） */
  requireToken?: boolean;
  manageToken?: string;
  /** 供 UI 控制系统代理、HTTPS MITM 等外部动作 */
  actions?: {
    setSystemProxy?: (address: string | null) => Promise<void>;
    setMitm?: (enabled: boolean) => Promise<void> | void;
    getMitm?: () => boolean;
  };
}

/**
 * 管理端只允许同源访问，不主动开放 CORS：控制台由本服务同源提供，
 * 通配 CORS 会让任意网页读取抓包数据并预检通过跨域改写规则。
 */
function isSameOrigin(req: IncomingMessage): boolean {
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    return new URL(String(origin)).host === req.headers.host;
  } catch {
    return false;
  }
}

/** 防御 DNS rebinding：管理端 Host 必须是 loopback 地址，不接受外部域名 */
function isLoopbackHost(host: string): boolean {
  try {
    const hostname = new URL(`http://${host}`).hostname.replace(/^\[|\]$/g, '').toLowerCase();
    return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1';
  } catch {
    return false;
  }
}

function tokenMatches(provided: string | undefined, expected: string): boolean {
  if (!provided || provided.length !== expected.length) return false;
  return crypto.timingSafeEqual(Buffer.from(provided), Buffer.from(expected));
}

function sendJson(res: ServerResponse, status: number, data: unknown): void {
  const body = Buffer.from(JSON.stringify(data), 'utf8');
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(body.length),
    'cache-control': 'no-store'
  });
  res.end(body);
}

function sendDownload(res: ServerResponse, filename: string, content: string): void {
  const body = Buffer.from(content, 'utf8');
  res.writeHead(200, {
    'content-type': 'application/json; charset=utf-8',
    'content-disposition': `attachment; filename="${filename}"`,
    'content-length': String(body.length)
  });
  res.end(body);
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8');
}

function clampLimit(raw: string | null, fallback: number, max: number): number {
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) return fallback;
  return Math.min(max, Math.floor(value));
}

/** 供抓包页规则下拉框使用的轻量规则描述 */
export interface RuleOption {
  id: string;
  line: number;
  raw: string;
  pattern: string;
  group?: string;
  enabled: boolean;
  operators: string[];
}

function ruleOptions(rules: ProxyRule[]): RuleOption[] {
  return rules.map((rule) => ({
    id: rule.id,
    line: rule.line,
    raw: rule.raw,
    pattern: rule.pattern,
    group: rule.group,
    enabled: rule.enabled,
    operators: rule.operators.map((entry) => entry.name)
  }));
}

export class ManageServer implements ProxyHandle {
  private readonly options: ManageServerOptions;
  private readonly server: http.Server;
  private readonly eventClients = new Set<ServerResponse>();
  private readonly eventTimers = new Map<ServerResponse, ReturnType<typeof setInterval>>();
  private unsubscribeCaptures?: () => void;
  private unsubscribeImports?: () => void;
  /** 外部导入抓包存储（独立 TAB 展示） */
  readonly importedCaptures: CaptureStore;
  private port = 0;
  private readonly manageToken: string;

  constructor(options: ManageServerOptions) {
    this.options = options;
    this.importedCaptures = options.importedCaptures ?? new CaptureStore(1000);
    this.manageToken = options.manageToken || crypto.randomBytes(16).toString('hex');
    this.server = http.createServer((req, res) => void this.handle(req, res));
    // SSE 只复用管理服务器的现有 listener（共享端口时由代理侧做 loopback 限制），不另开监听端口。
    this.unsubscribeCaptures = options.captures.subscribe((event) => {
      this.broadcast('captures', {
        type: 'captures',
        total: event.total,
        importedTotal: this.importedCaptures.size,
        paused: event.paused,
        change: event.type
      });
    });
    this.unsubscribeImports = this.importedCaptures.subscribe((event) => {
      this.broadcast('captures', {
        type: 'captures',
        total: options.captures.size,
        importedTotal: event.total,
        paused: options.captures.isPaused,
        change: `import-${event.type}`
      });
    });
  }

  /** 供宿主写入 instance.json，供同机客户端调用管理 API */
  get token(): string {
    return this.manageToken;
  }

  /** 向已连接的控制台推送轻量事件；无连接时为空操作。 */
  private broadcast(type: string, payload: Record<string, unknown>): void {
    if (!this.eventClients.size) return;
    const frame = `event: ${type}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const client of this.eventClients) {
      try {
        client.write(frame);
      } catch {
        /* 断开的连接由 close 事件清理 */
      }
    }
  }

  /** GET /api/events：EventSource 长连接，浏览器侧不可用时自动回退轮询。 */
  private openEventStream(req: IncomingMessage, res: ServerResponse): void {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no'
    });
    res.write(`retry: 2000\nevent: status\ndata: ${JSON.stringify({
      type: 'status',
      captures: this.options.captures.size,
      importedCaptures: this.importedCaptures.size,
      paused: this.options.captures.isPaused
    })}\n\n`);
    this.eventClients.add(res);
    const timer = setInterval(() => {
      try {
        res.write(': heartbeat\n\n');
      } catch {
        res.end();
      }
    }, 15000);
    this.eventTimers.set(res, timer);
    const cleanup = (): void => {
      clearInterval(timer);
      this.eventTimers.delete(res);
      this.eventClients.delete(res);
      res.removeListener('close', cleanup);
      res.removeListener('error', cleanup);
    };
    res.once('close', cleanup);
    res.once('error', cleanup);
    req.once('aborted', () => res.end());
  }

  private closeEventStreams(): void {
    for (const [client, timer] of this.eventTimers) {
      clearInterval(timer);
      client.end();
    }
    this.eventTimers.clear();
    this.eventClients.clear();
  }

  async listen(): Promise<this> {
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(this.options.port, this.options.host || '127.0.0.1', resolve);
    });
    const address = this.server.address();
    this.port = typeof address === 'object' && address ? address.port : this.options.port;
    return this;
  }

  get listeningPort(): number {
    return this.port;
  }

  /** 共享 listener 模式下回填实际监听端口，供 status 使用。 */
  setListeningPort(port: number): void {
    this.port = port;
  }

  private extraOperators(): string[] {
    const builtin = new Set(getOperatorReference().map((ref) => ref.name));
    return this.options.engine.operatorNames().filter((name) => !builtin.has(name));
  }

  private valueKeys(values: Record<string, string> = {}): string[] {
    return Object.keys(values || {});
  }

  /** 请求处理入口；独立 listen 与共享 listener 两条路径共用。 */
  async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const { pathname, searchParams } = url;
    try {
      if (this.options.requireToken && !isLoopbackHost(req.headers.host || '')) {
        return sendJson(res, 403, { message: 'management requires a loopback Host' });
      }
      // 无 Origin 的 curl / Node 客户端沿用既有行为；带跨站 Origin 的写请求一律拒绝（CSRF 防护）
      if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method || '') && !isSameOrigin(req)) {
        return sendJson(res, 403, { message: 'cross-origin management requests are not allowed' });
      }
      if (this.options.requireToken && pathname.startsWith('/api/') && pathname !== '/api/status') {
        const headerToken = typeof req.headers['x-jproxy-token'] === 'string' ? req.headers['x-jproxy-token'] : undefined;
        if (!tokenMatches(headerToken || searchParams.get('token') || undefined, this.manageToken)) {
          return sendJson(res, 403, { message: 'invalid management token' });
        }
      }
      if (req.method === 'OPTIONS') return sendJson(res, 204, {});
      if (pathname === '/favicon.ico' && req.method === 'GET') {
        const body = Buffer.from(FAVICON_SVG, 'utf8');
        res.writeHead(200, {
          'content-type': 'image/svg+xml',
          'content-length': String(body.length),
          'cache-control': 'public, max-age=86400'
        });
        res.end(body);
        return;
      }
      if ((pathname === '/' || pathname === '/index.html') && req.method === 'GET') {
        const body = Buffer.from(consoleHtml(this.options.requireToken ? this.manageToken : ''), 'utf8');
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'content-length': String(body.length),
          'cache-control': 'no-store'
        });
        res.end(body);
        return;
      }

      if (pathname === '/api/status' && req.method === 'GET') {
        return sendJson(res, 200, {
          product: PRODUCT_NAME,
          version: getVersion(),
          captures: this.options.captures.size,
          importedCaptures: this.importedCaptures.size,
          capturesPaused: this.options.captures.isPaused,
          rules: this.options.engine.getRuleSet().rules.length,
          operators: this.extraOperators(),
          mitm: this.options.actions?.getMitm?.() ?? false,
          platform: process.platform,
          ...(this.options.getStatus?.() || {})
        });
      }

      if (pathname === '/api/events' && req.method === 'GET') {
        return this.openEventStream(req, res);
      }

      if (pathname === '/api/rules') {
        if (req.method === 'GET') {
          const set = this.options.engine.getRuleSet();
          return sendJson(res, 200, {
            raw: set.raw,
            values: set.values,
            rules: ruleOptions(set.rules),
            validation: validateRules(set.raw, this.extraOperators(), this.valueKeys(set.values))
          });
        }
        if (req.method === 'PUT') {
          let body: { raw?: unknown; values?: unknown };
          try {
            body = JSON.parse(await readBody(req)) as { raw?: unknown; values?: unknown };
          } catch {
            return sendJson(res, 400, { message: '请求体不是合法 JSON' });
          }
          if (typeof body.raw !== 'string') return sendJson(res, 400, { message: 'raw must be a string' });
          const values = body.values && typeof body.values === 'object' ? (body.values as Record<string, string>) : {};
          const validation = validateRules(body.raw, this.extraOperators(), this.valueKeys(values));
          if (!validation.ok) {
            return sendJson(res, 422, { message: '规则存在错误，未保存', validation });
          }
          this.options.engine.setRules(body.raw, values);
          try {
            await this.options.onRulesChanged?.(body.raw, values);
          } catch (err) {
            return sendJson(res, 500, { message: `规则已生效，但写入文件失败：${(err as Error).message}` });
          }
          this.broadcast('rules', { type: 'rules', rules: this.options.engine.getRuleSet().rules.length });
          return sendJson(res, 200, { ok: true, validation });
        }
      }

      if (pathname === '/api/rules/validate' && req.method === 'POST') {
        const body = JSON.parse(await readBody(req)) as { raw?: unknown; values?: unknown };
        if (typeof body.raw !== 'string') return sendJson(res, 400, { message: 'raw must be a string' });
        const values = body.values && typeof body.values === 'object' ? (body.values as Record<string, string>) : {};
        return sendJson(res, 200, validateRules(body.raw, this.extraOperators(), this.valueKeys(values)));
      }

      if (pathname === '/api/rules/test' && req.method === 'POST') {
        const body = JSON.parse(await readBody(req)) as { pattern?: unknown; url?: unknown };
        if (typeof body.pattern !== 'string' || typeof body.url !== 'string') {
          return sendJson(res, 400, { message: 'pattern and url are required' });
        }
        let matched = false;
        try {
          matched = testPattern(body.pattern, body.url);
        } catch {
          matched = false;
        }
        return sendJson(res, 200, { matched });
      }

      if (pathname === '/api/operators' && req.method === 'GET') {
        return sendJson(res, 200, {
          builtin: getOperatorReference(),
          custom: this.extraOperators()
        });
      }

      if (pathname === '/api/plugins' && req.method === 'GET') {
        return sendJson(res, 200, getPluginDescriptors());
      }

      if (pathname === '/api/plugins/status' && req.method === 'GET') {
        return sendJson(res, 200, getPluginReport());
      }

      if (pathname === '/api/plugins/reload' && req.method === 'POST') {
        const result = await reloadPlugins({ engine: this.options.engine });
        return sendJson(res, 200, { ...result.report, plugins: result.plugins });
      }

      if (pathname === '/api/captures') {
        if (req.method === 'DELETE') {
          const imported = searchParams.get('source') === 'imported';
          const pkg = searchParams.get('package') || '';
          if (imported) {
            if (pkg) this.importedCaptures.removeWhere((ctx) => (ctx.importSource || 'imported') === pkg);
            else this.importedCaptures.clear();
          } else this.options.captures.clear();
          return sendJson(res, 200, { ok: true, source: imported ? 'imported' : 'live', package: pkg || undefined });
        }
        if (req.method === 'GET') {
          const query = searchParams.get('q') || '';
          const rule = searchParams.get('rule') || undefined;
          const unmatched = searchParams.get('unmatched') === '1';
          const imported = searchParams.get('source') === 'imported';
          const pkg = searchParams.get('package') || '';
          const limit = clampLimit(searchParams.get('limit'), 200, 500);
          const store = imported ? this.importedCaptures : this.options.captures;
          const list = store.filter(query, limit, rule, unmatched, imported ? pkg : undefined).map(captureToSummary);
          const liveFacets = this.options.captures.facets(query);
          const importFacets = this.importedCaptures.facets(query);
          return sendJson(res, 200, {
            total: store.size,
            items: list,
            source: imported ? 'imported' : 'live',
            package: imported ? pkg || undefined : undefined,
            importTabs: this.importedCaptures.importPackages(),
            ruleFacets: liveFacets.rules,
            unmatched: liveFacets.unmatched,
            liveMatching: liveFacets.total,
            importedTotal: this.importedCaptures.size,
            importedMatching: importFacets.total
          });
        }
      }

      if (pathname === '/api/captures/import' && req.method === 'POST') {
        const raw = await readBody(req);
        if (!raw.trim()) return sendJson(res, 400, { message: '导入内容为空' });
        let parsed: unknown;
        try {
          parsed = JSON.parse(raw);
        } catch {
          return sendJson(res, 400, { message: '请求体不是合法 JSON' });
        }
        // 支持两种请求体：{ content, filename } 包装，或直接提交 HAR / JSON 抓包内容
        const isObject = !!parsed && typeof parsed === 'object' && !Array.isArray(parsed);
        const record = (parsed || {}) as Record<string, unknown>;
        const wrapper = isObject && typeof record.content === 'string' &&
          !('log' in record) && !('entries' in record) && !('url' in record) && !('method' in record);
        const content = wrapper ? String(record.content) : raw;
        const stampName = new Date().toISOString().replace(/[:.]/g, '-');
        const filename = wrapper && typeof record.filename === 'string' && record.filename.trim()
          ? record.filename.trim()
          : searchParams.get('filename') || '';
        const packageName = filename || `import-${stampName}`;
        let result;
        try {
          result = parseCaptureImport(content, { source: packageName });
        } catch (err) {
          return sendJson(res, 400, { message: (err as Error).message });
        }
        // 同名包重复导入时覆盖旧记录，保证每个包一个 TAB 且内容最新
        this.importedCaptures.removeWhere((ctx) => (ctx.importSource || 'imported') === packageName);
        for (const ctx of result.captures) this.importedCaptures.push(ctx);
        return sendJson(res, 200, {
          ok: true,
          format: result.format,
          imported: result.captures.length,
          total: result.total,
          skipped: result.skipped,
          source: packageName,
          package: packageName,
          stored: this.importedCaptures.size,
          importTabs: this.importedCaptures.importPackages()
        });
      }

      // 注意：必须先于 /api/captures/:id 匹配，否则 pause 会被当成抓包 id。
      if (pathname === '/api/captures/pause') {
        if (req.method === 'GET') return sendJson(res, 200, { paused: this.options.captures.isPaused });
        if (req.method === 'POST') {
          let body: { paused?: unknown };
          try {
            body = JSON.parse(await readBody(req)) as { paused?: unknown };
          } catch {
            return sendJson(res, 400, { message: '请求体不是合法 JSON' });
          }
          if (typeof body.paused !== 'boolean') return sendJson(res, 400, { message: 'paused must be a boolean' });
          this.options.captures.setPaused(body.paused);
          this.broadcast('status', { type: 'status', paused: body.paused, capturesPaused: body.paused });
          return sendJson(res, 200, { ok: true, paused: body.paused });
        }
      }

      const captureMatch = /^\/api\/captures\/([A-Za-z0-9-]+)(?:\/(har))?$/.exec(pathname);
      if (captureMatch) {
        let store: CaptureStore = this.options.captures;
        let ctx = store.get(captureMatch[1]);
        if (!ctx) {
          store = this.importedCaptures;
          ctx = store.get(captureMatch[1]);
        }
        if (!ctx) return sendJson(res, 404, { message: 'capture not found' });
        if (req.method === 'DELETE') {
          store.remove(ctx.id);
          return sendJson(res, 200, { ok: true });
        }
        if (req.method === 'GET') {
          if (captureMatch[2] === 'har') return sendJson(res, 200, JSON.parse(await toHarAsync([ctx])));
          const set = this.options.engine.getRuleSet();
          const [request, response] = await Promise.all([
            decodeCaptureBodyAsync(ctx.reqBody, ctx.reqHeaders),
            decodeCaptureBodyAsync(ctx.resBody, ctx.resHeaders)
          ]);
          return sendJson(res, 200, {
            id: ctx.id,
            startedAt: ctx.startedAt,
            endedAt: ctx.endedAt,
            method: ctx.method,
            url: ctx.url,
            httpVersion: ctx.httpVersion,
            isHttps: ctx.isHttps,
            isWebSocket: ctx.isWebSocket,
            statusCode: ctx.statusCode,
            statusMessage: ctx.statusMessage,
            remoteIp: ctx.remoteIp,
            clientPort: ctx.clientPort,
            targetIp: ctx.targetIp,
            targetPort: ctx.targetPort,
            upstreamUrl: ctx.upstreamUrl,
            upstreamProxy: ctx.upstreamProxy,
            timing: ctx.timing,
            error: ctx.error,
            imported: !!ctx.imported,
            ...(ctx.imported ? {
              importSource: ctx.importSource,
              importFormat: ctx.importFormat,
              importedAt: ctx.importedAt
            } : {}),
            reqHeaders: request.headers,
            resHeaders: response.headers,
            reqBody: request.text,
            resBody: response.text,
            reqBase64: request.base64,
            resBase64: response.base64,
            reqBinary: request.isBinary,
            resBinary: response.isBinary,
            ...(request.truncated ? { reqTruncated: true } : {}),
            ...(response.truncated ? { resTruncated: true } : {}),
            ...(request.encoding ? { reqEncoding: request.encoding } : {}),
            ...(response.encoding ? { resEncoding: response.encoding } : {}),
            reqBodySize: ctx.reqBody?.length ?? 0,
            resBodySize: ctx.resBody?.length ?? 0,
            matchedRules: ctx.matchedRules.map((rule) => ({
              id: rule.id,
              line: rule.line,
              raw: rule.raw,
              pattern: rule.pattern,
              operators: rule.operators.map((op) => op.name),
              valueRefs: Object.entries(set.values)
                .filter(([name]) => rule.operators.some((op) => op.value.includes(`{${name}}`)))
                .map(([name]) => name)
            }))
          });
        }
      }

      if (pathname === '/api/ca' && req.method === 'GET') {
        const paths = await ensureCA(this.options.caDir || defaultCADir());
        const cert = await fsp.readFile(paths.cert, 'utf8');
        return sendJson(res, 200, {
          cert,
          path: paths.cert,
          platform: process.platform,
          command: caInstallCommand(paths),
          trusted: await isCaTrusted(paths)
        });
      }

      if (pathname === '/api/ca/cert' && req.method === 'GET') {
        const paths = await ensureCA(this.options.caDir || defaultCADir());
        const cert = await fsp.readFile(paths.cert, 'utf8');
        const body = Buffer.from(cert, 'utf8');
        res.writeHead(200, {
          'content-type': 'application/x-pem-file; charset=utf-8',
          'content-disposition': 'attachment; filename="jproxy-ca.cert.pem"',
          'content-length': String(body.length),
          'cache-control': 'no-store'
        });
        res.end(body);
        return;
      }

      if (pathname === '/api/ca/install' && req.method === 'POST') {
        const paths = await ensureCA(this.options.caDir || defaultCADir());
        return sendJson(res, 200, await installCaCert(paths));
      }

      if (pathname === '/api/mitm' && req.method === 'POST') {
        if (!this.options.actions?.setMitm) {
          return sendJson(res, 501, { message: '当前运行方式不支持切换 MITM' });
        }
        const body = JSON.parse(await readBody(req)) as { enabled?: unknown };
        if (typeof body.enabled !== 'boolean') return sendJson(res, 400, { message: 'enabled must be a boolean' });
        await this.options.actions.setMitm(body.enabled);
        return sendJson(res, 200, { ok: true, mitm: this.options.actions.getMitm?.() ?? body.enabled });
      }

      if (pathname === '/api/export' && req.method === 'GET') {
        const query = searchParams.get('q') || '';
        const rule = searchParams.get('rule') || undefined;
        const unmatched = searchParams.get('unmatched') === '1';
        const imported = searchParams.get('source') === 'imported';
        const pkg = searchParams.get('package') || '';
        const store = imported ? this.importedCaptures : this.options.captures;
        const ids = (searchParams.get('ids') || '').split(',').filter(Boolean);
        const list = ids.length
          ? store.pick(ids)
          : store.filter(query, 500, rule, unmatched, imported ? pkg : undefined);
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        return sendDownload(res, `jproxy-${stamp}.har`, await toHarAsync(list, undefined, ids.length > 0));
      }

      if (pathname === '/api/system-proxy' && req.method === 'POST') {
        if (!this.options.actions?.setSystemProxy) {
          return sendJson(res, 501, { message: '当前运行方式不支持设置系统代理，请使用 jproxy proxy 命令' });
        }
        const body = JSON.parse(await readBody(req)) as { address?: unknown };
        if (body.address !== null && typeof body.address !== 'string') {
          return sendJson(res, 400, { message: 'address must be a string or null' });
        }
        try {
          await this.options.actions.setSystemProxy(body.address);
        } catch (err) {
          return sendJson(res, 500, { message: (err as Error).message });
        }
        return sendJson(res, 200, { ok: true, address: body.address });
      }

      sendJson(res, 404, { message: 'not found' });
    } catch (err) {
      sendJson(res, 500, { message: (err as Error).message });
    }
  }

  async close(): Promise<void> {
    this.closeEventStreams();
    this.unsubscribeCaptures?.();
    this.unsubscribeCaptures = undefined;
    this.unsubscribeImports?.();
    this.unsubscribeImports = undefined;
    if (!this.server.listening) return;
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }
}

/** 兼容旧调用：返回控制台页面 */
export function dashboardHtml(): string {
  return consoleHtml();
}
