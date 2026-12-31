/** 连接到已运行的 jProxy 实例（CLI 或其他编辑器扩展）的本地管理 API 客户端 */

import http from 'node:http';
import type { RuleOption } from '@jproxy/core/ui/console-app';

export class LocalClientError extends Error {
  readonly status: number;
  readonly validation?: unknown;

  constructor(message: string, status: number, validation?: unknown) {
    super(message);
    this.name = 'LocalClientError';
    this.status = status;
    this.validation = validation;
  }
}

interface RawResponse {
  status: number;
  text: string;
  json?: Record<string, unknown>;
}

export class LocalClient {
  constructor(readonly port: number, readonly token?: string) {}

  private request(method: string, route: string, body?: unknown): Promise<RawResponse> {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    return new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port: this.port,
          path: route,
          method,
          headers: {
            ...(payload ? { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(payload)) } : {}),
            ...(this.token ? { 'x-jproxy-token': this.token } : {})
          }
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            let json: Record<string, unknown> | undefined;
            try {
              json = JSON.parse(text) as Record<string, unknown>;
            } catch {
              json = undefined;
            }
            resolve({ status: res.statusCode || 0, text, json });
          });
        }
      );
      req.setTimeout(2000, () => req.destroy(new Error('local jProxy request timed out')));
      req.once('error', reject);
      if (payload) req.write(payload);
      req.end();
    });
  }

  private async call<T>(method: string, route: string, body?: unknown): Promise<T> {
    const response = await this.request(method, route, body);
    if (response.status < 200 || response.status >= 300) {
      const message =
        typeof response.json?.message === 'string'
          ? response.json.message
          : response.text.slice(0, 200) || `local jProxy returned ${response.status}`;
      throw new LocalClientError(message, response.status, response.json?.validation);
    }
    return (response.json ?? response.text) as T;
  }

  getStatus(): Promise<Record<string, unknown>> {
    return this.call('GET', '/api/status');
  }

  getRules(): Promise<{ raw: string; values: Record<string, string>; rules: RuleOption[]; validation: unknown }> {
    return this.call('GET', '/api/rules');
  }

  saveRules(raw: string, values: Record<string, string>): Promise<{ ok: boolean; validation: unknown }> {
    return this.call('PUT', '/api/rules', { raw, values });
  }

  validateRules(raw: string, values?: Record<string, string>): Promise<unknown> {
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

  getCaptures(
    query = '',
    limit = 200,
    rule?: string,
    options?: { source?: 'live' | 'imported'; unmatched?: boolean; package?: string }
  ): Promise<{
    total: number;
    items: unknown[];
    ruleFacets?: Array<{ rule: string; count: number }>;
    unmatched?: number;
    liveMatching?: number;
    importedTotal?: number;
    importedMatching?: number;
    source?: 'live' | 'imported';
    package?: string;
    importTabs?: Array<{ name: string; count: number }>;
  }> {
    const search = new URLSearchParams();
    if (query) search.set('q', query);
    if (rule) search.set('rule', rule);
    if (options?.source === 'imported') search.set('source', 'imported');
    if (options?.unmatched) search.set('unmatched', '1');
    if (options?.package) search.set('package', options.package);
    search.set('limit', String(limit));
    return this.call('GET', `/api/captures?${search.toString()}`);
  }

  getCapture(id: string): Promise<unknown> {
    return this.call('GET', `/api/captures/${encodeURIComponent(id)}`);
  }

  async deleteCapture(id: string): Promise<void> {
    await this.call('DELETE', `/api/captures/${encodeURIComponent(id)}`);
  }

  async clearCaptures(source?: 'live' | 'imported', pkg?: string): Promise<void> {
    const params = new URLSearchParams();
    if (source === 'imported') params.set('source', 'imported');
    if (pkg) params.set('package', pkg);
    const suffix = params.toString();
    await this.call('DELETE', `/api/captures${suffix ? `?${suffix}` : ''}`);
  }

  importCaptures(content: string, filename?: string): Promise<{ imported: number; skipped?: number; format?: string; total?: number; stored?: number; source?: string; package?: string; importTabs?: Array<{ name: string; count: number }> }> {
    return this.call('POST', '/api/captures/import', { content, ...(filename ? { filename } : {}) });
  }

  async exportHar(
    query = '',
    rule?: string,
    ids?: string[],
    options?: { source?: 'live' | 'imported'; unmatched?: boolean; package?: string }
  ): Promise<string> {
    const search = new URLSearchParams();
    if (query) search.set('q', query);
    if (rule) search.set('rule', rule);
    if (ids?.length) search.set('ids', ids.join(','));
    if (options?.source === 'imported') search.set('source', 'imported');
    if (options?.unmatched) search.set('unmatched', '1');
    if (options?.package) search.set('package', options.package);
    const suffix = search.toString();
    const response = await this.request('GET', `/api/export${suffix ? `?${suffix}` : ''}`);
    if (response.status < 200 || response.status >= 300) throw new Error(response.text.slice(0, 200));
    return response.text;
  }
}
