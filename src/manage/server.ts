/**
 * 管理服务器：规则/值读写与校验、抓包查询/详情/删除/导出、插件与操作符参考。
 * 可独立监听，也可由外部 http.Server 分流后调用 handle()（CLI 共享端口模式）。
 * 控制台页面见 ./console。
 * @module manage/server
 */

import http from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ProxyHandle, ProxyRule } from '../types';
import type { RuleEngine } from '../rules/engine';
import type { CaptureStore } from '../core/capture-store';
import { captureToSummary } from '../core/capture-store';
import { getPlugins } from '../plugin/index';
import { PRODUCT_NAME } from '../core/constants';
import { getOperatorReference, testPattern, validateRules } from '../rules';
import { toHar, getVersion } from '../core/har';
import { consoleHtml } from './console';

export interface ManageServerOptions {
  port: number;
  host?: string;
  engine: RuleEngine;
  captures: CaptureStore;
  onRulesChanged?: (raw: string, values: Record<string, string>) => void | Promise<void>;
  getStatus?: () => Record<string, unknown>;
  /** 供 UI 控制系统代理等外部动作 */
  actions?: {
    setSystemProxy?: (address: string | null) => Promise<void>;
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
  private port = 0;

  constructor(options: ManageServerOptions) {
    this.options = options;
    this.server = http.createServer((req, res) => void this.handle(req, res));
    // SSE 只复用管理服务器的现有 listener（共享端口时由代理侧做 loopback 限制），不另开监听端口。
    this.unsubscribeCaptures = options.captures.subscribe((event) => {
      this.broadcast('captures', { type: 'captures', total: event.total, paused: event.paused, change: event.type });
    });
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
      // 无 Origin 的 curl / Node 客户端沿用既有行为；带跨站 Origin 的写请求一律拒绝（CSRF 防护）
      if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method || '') && !isSameOrigin(req)) {
        return sendJson(res, 403, { message: 'cross-origin management requests are not allowed' });
      }
      if (req.method === 'OPTIONS') return sendJson(res, 204, {});
      if (pathname === '/favicon.ico' && req.method === 'GET') {
        res.writeHead(204, { 'cache-control': 'public, max-age=86400' });
        res.end();
        return;
      }
      if ((pathname === '/' || pathname === '/index.html') && req.method === 'GET') {
        const body = Buffer.from(consoleHtml(), 'utf8');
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
          capturesPaused: this.options.captures.isPaused,
          rules: this.options.engine.getRuleSet().rules.length,
          operators: this.extraOperators(),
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
        return sendJson(
          res,
          200,
          getPlugins().map((plugin) => ({
            name: plugin.name,
            version: plugin.version,
            ui: plugin.ui,
            operators: (plugin.operators || []).map((operator) => operator.name),
            scripts: Object.keys(plugin.scripts || {})
          }))
        );
      }

      if (pathname === '/api/captures') {
        if (req.method === 'DELETE') {
          this.options.captures.clear();
          return sendJson(res, 200, { ok: true });
        }
        if (req.method === 'GET') {
          const query = searchParams.get('q') || '';
          const rule = searchParams.get('rule') || undefined;
          const limit = clampLimit(searchParams.get('limit'), 200, 500);
          const list = this.options.captures.filter(query, limit, rule).map(captureToSummary);
          return sendJson(res, 200, { total: this.options.captures.size, items: list });
        }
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
        const ctx = this.options.captures.get(captureMatch[1]);
        if (!ctx) return sendJson(res, 404, { message: 'capture not found' });
        if (req.method === 'DELETE') {
          this.options.captures.remove(ctx.id);
          return sendJson(res, 200, { ok: true });
        }
        if (req.method === 'GET') {
          if (captureMatch[2] === 'har') return sendJson(res, 200, JSON.parse(toHar([ctx])));
          const set = this.options.engine.getRuleSet();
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
            reqHeaders: ctx.reqHeaders,
            resHeaders: ctx.resHeaders,
            reqBody: ctx.reqBody ? ctx.reqBody.subarray(0, 256 * 1024).toString('utf8') : '',
            resBody: ctx.resBody ? ctx.resBody.subarray(0, 256 * 1024).toString('utf8') : '',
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

      if (pathname === '/api/export' && req.method === 'GET') {
        const query = searchParams.get('q') || '';
        const rule = searchParams.get('rule') || undefined;
        const ids = (searchParams.get('ids') || '').split(',').filter(Boolean);
        const list = ids.length ? this.options.captures.pick(ids) : this.options.captures.filter(query, 500, rule);
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        return sendDownload(res, `jproxy-${stamp}.har`, toHar(list, undefined, ids.length > 0));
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
    if (!this.server.listening) return;
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }
}

/** 兼容旧调用：返回控制台页面 */
export function dashboardHtml(): string {
  return consoleHtml();
}
