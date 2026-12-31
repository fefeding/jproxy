/**
 * 本地 jProxy 管理 API 客户端：自动发现运行中的实例（instance.json + manageToken），
 * 供 CLI、MCP server 与 VS Code 命令共用，不暴露 token 给调用方。
 * @module ai/client
 */

import http from 'node:http';
import { readInstance, type InstanceInfo } from '../core/instance';
import { analyzeCaptures, formatAnalysisMarkdown, type CaptureAnalysis, type CaptureLike } from './analyze';
import { redactCaptureDetail, redactHar } from './redact';

export interface JProxyClientOptions {
  port?: number;
  token?: string;
  timeoutMs?: number;
  /** 注入实例发现逻辑，便于测试 */
  discover?: () => Promise<InstanceInfo | undefined>;
}

export interface CapturesQuery {
  q?: string;
  rule?: string;
  limit?: number;
  /** 数据范围：live（默认实时抓包）或 imported（外部导入） */
  source?: 'live' | 'imported';
  /** 只看未命中任何规则的记录 */
  unmatched?: boolean;
  /** 导入抓包所属包（文件名），与 source=imported 搭配 */
  package?: string;
}

export interface ExportHarQuery {
  q?: string;
  rule?: string;
  ids?: string[];
  redact?: boolean;
  source?: 'live' | 'imported';
  unmatched?: boolean;
  package?: string;
}

export class JProxyApiError extends Error {
  readonly status: number;
  readonly body?: unknown;

  constructor(message: string, status: number, body?: unknown) {
    super(message);
    this.name = 'JProxyApiError';
    this.status = status;
    this.body = body;
  }
}

interface RawResponse {
  status: number;
  text: string;
}

function isConnectionError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return code === 'ECONNREFUSED' || code === 'ECONNRESET' || code === 'ETIMEDOUT' || code === 'ENOTFOUND'
    || (err instanceof Error && err.message.includes('timed out'));
}

export class JProxyApiClient {
  private readonly options: JProxyClientOptions;
  private resolved?: { port: number; token?: string };

  constructor(options: JProxyClientOptions = {}) {
    this.options = options;
  }

  /** 解析端口与令牌：显式参数优先，其次读 ~/.jproxy/instance.json */
  async resolve(): Promise<{ port: number; token?: string }> {
    if (this.resolved) return this.resolved;
    const info = await (this.options.discover || readInstance)();
    const port = this.options.port ?? info?.port;
    if (!port) {
      throw new JProxyApiError('未找到运行中的 jProxy 实例；请先执行 jproxy start 或在 VS Code 中启动代理', 503);
    }
    const token = this.options.token ?? info?.manageToken;
    this.resolved = { port, token };
    return this.resolved;
  }

  private requestOnce(
    port: number,
    token: string | undefined,
    method: string,
    route: string,
    body?: unknown
  ): Promise<RawResponse> {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    return new Promise<RawResponse>((resolve, reject) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port,
          path: route,
          method,
          headers: {
            host: `127.0.0.1:${port}`,
            ...(payload ? { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(payload)) } : {}),
            ...(token ? { 'x-jproxy-token': token } : {})
          }
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
          res.on('end', () => resolve({ status: res.statusCode || 0, text: Buffer.concat(chunks).toString('utf8') }));
        }
      );
      req.setTimeout(this.options.timeoutMs || 15000, () => req.destroy(new Error('jProxy management request timed out')));
      req.once('error', reject);
      if (payload) req.write(payload);
      req.end();
    });
  }

  private async request(method: string, route: string, body?: unknown): Promise<RawResponse> {
    const { port, token } = await this.resolve();
    try {
      return await this.requestOnce(port, token, method, route, body);
    } catch (err) {
      if (this.options.port || !isConnectionError(err)) throw err;
      // 实例重启（尤其端口回退换端口）后失效缓存并重新发现一次；
      // 只有端口或令牌变化才重试，避免对同一实例重复执行写操作。
      this.resolved = undefined;
      const refreshed = await this.resolve();
      if (refreshed.port === port && refreshed.token === token) throw err;
      return this.requestOnce(refreshed.port, refreshed.token, method, route, body);
    }
  }

  private async call<T>(method: string, route: string, body?: unknown): Promise<T> {
    const response = await this.request(method, route, body);
    let parsed: unknown = response.text;
    try {
      parsed = JSON.parse(response.text);
    } catch {
      /* 非 JSON 响应保留文本 */
    }
    if (response.status < 200 || response.status >= 300) {
      const message = typeof (parsed as Record<string, unknown>)?.message === 'string'
        ? String((parsed as Record<string, unknown>).message)
        : `jProxy API ${method} ${route} failed (${response.status})`;
      throw new JProxyApiError(message, response.status, parsed);
    }
    return parsed as T;
  }

  getStatus(): Promise<Record<string, unknown>> {
    return this.call('GET', '/api/status');
  }

  getCaptures(query: CapturesQuery = {}): Promise<{ total: number; items: CaptureLike[] }> {
    const search = new URLSearchParams();
    if (query.q) search.set('q', query.q);
    if (query.rule) search.set('rule', query.rule);
    if (query.source === 'imported') search.set('source', 'imported');
    if (query.unmatched) search.set('unmatched', '1');
    if (query.package) search.set('package', query.package);
    search.set('limit', String(Math.min(500, Math.max(1, query.limit || 500))));
    return this.call('GET', `/api/captures?${search.toString()}`);
  }

  /** 导入外部抓包（HAR 1.2 或 jProxy JSON 导出文本），每个文件名为一个导入包。 */
  importCaptures(
    content: string,
    filename?: string
  ): Promise<{ ok?: boolean; imported: number; skipped?: number; format?: string; total?: number; stored?: number; package?: string; source?: string }> {
    return this.call('POST', '/api/captures/import', { content, ...(filename ? { filename } : {}) });
  }

  async getCapture(id: string, options: { redact?: boolean } = {}): Promise<Record<string, unknown>> {
    if (!/^[A-Za-z0-9-]+$/.test(id)) throw new JProxyApiError('invalid capture id', 400);
    const detail = await this.call<Record<string, unknown>>('GET', `/api/captures/${encodeURIComponent(id)}`);
    return options.redact ? redactCaptureDetail(detail) : detail;
  }

  getRules(): Promise<{ raw: string; values: Record<string, string>; rules: unknown[]; validation: unknown }> {
    return this.call('GET', '/api/rules');
  }

  updateRules(raw: string, values: Record<string, string> = {}): Promise<{ ok: boolean; validation: unknown }> {
    return this.call('PUT', '/api/rules', { raw, values });
  }

  validateRules(raw: string, values: Record<string, string> = {}): Promise<unknown> {
    return this.call('POST', '/api/rules/validate', { raw, values });
  }

  testPattern(pattern: string, url: string): Promise<{ matched: boolean }> {
    return this.call('POST', '/api/rules/test', { pattern, url });
  }

  getOperators(): Promise<{ builtin: unknown[]; custom: string[] }> {
    return this.call('GET', '/api/operators');
  }

  getPlugins(): Promise<unknown[]> {
    return this.call('GET', '/api/plugins');
  }

  getPluginStatus(): Promise<Record<string, unknown>> {
    return this.call('GET', '/api/plugins/status');
  }

  reloadPlugins(): Promise<Record<string, unknown>> {
    return this.call('POST', '/api/plugins/reload', {});
  }

  getPaused(): Promise<{ paused: boolean }> {
    return this.call('GET', '/api/captures/pause');
  }

  setPaused(paused: boolean): Promise<{ ok: boolean; paused: boolean }> {
    return this.call('POST', '/api/captures/pause', { paused });
  }

  async clearCaptures(source?: 'live' | 'imported', pkg?: string): Promise<{ ok: boolean }> {
    const params = new URLSearchParams();
    if (source === 'imported') params.set('source', 'imported');
    if (pkg) params.set('package', pkg);
    const suffix = params.toString();
    return this.call('DELETE', `/api/captures${suffix ? `?${suffix}` : ''}`);
  }

  getCa(): Promise<Record<string, unknown>> {
    return this.call('GET', '/api/ca');
  }

  async exportHar(query: ExportHarQuery = {}): Promise<string> {
    const search = new URLSearchParams();
    if (query.q) search.set('q', query.q);
    if (query.rule) search.set('rule', query.rule);
    if (query.ids?.length) search.set('ids', query.ids.join(','));
    if (query.source === 'imported') search.set('source', 'imported');
    if (query.unmatched) search.set('unmatched', '1');
    if (query.package) search.set('package', query.package);
    const suffix = search.toString();
    const response = await this.request('GET', `/api/export${suffix ? `?${suffix}` : ''}`);
    if (response.status < 200 || response.status >= 300) {
      throw new JProxyApiError(`jProxy export failed (${response.status})`, response.status);
    }
    if (query.redact) return JSON.stringify(redactHar(JSON.parse(response.text)), null, 2);
    return response.text;
  }

  /** 一次性拉取摘要并生成 AI 可读的分析结果 */
  async analyze(options: { q?: string; rule?: string; limit?: number; topN?: number; redact?: boolean } = {}): Promise<{
    analysis: CaptureAnalysis;
    markdown: string;
  }> {
    const { items } = await this.getCaptures({ q: options.q, rule: options.rule, limit: options.limit ?? 500 });
    const analysis = analyzeCaptures(items, { topN: options.topN, redact: options.redact !== false });
    return { analysis, markdown: formatAnalysisMarkdown(analysis) };
  }
}
