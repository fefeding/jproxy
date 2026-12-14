/** 抓包记录环形缓冲区 @module core/capture-store */

import type { RequestContext } from '../types';

export type CaptureJson = Omit<RequestContext, 'reqBody' | 'resBody' | 'matchedRules'> & {
  reqBody: string;
  resBody: string;
  matchedRules: string[];
};

/** 列表用的轻量摘要，不含 body */
export type CaptureSummary = Pick<
  RequestContext,
  'id' | 'startedAt' | 'method' | 'url' | 'host' | 'path' | 'isHttps' | 'statusCode' | 'isWebSocket' | 'error' | 'timing'
> & {
  matchedRules: string[];
  reqBodySize: number;
  resBodySize: number;
  mimeType: string;
};

const MAX_BODY = 64 * 1024;

/** 把 Context 转成可 JSON 化的数据（body 截到 64KB 并转 UTF-8 文本） */
export function captureToJson(ctx: RequestContext): CaptureJson {
  const { reqBody, resBody, matchedRules, ...rest } = ctx;
  return {
    ...rest,
    reqBody: bodyText(reqBody),
    resBody: bodyText(resBody),
    matchedRules: matchedRules.map((rule) => rule.raw)
  };
}

export function captureToSummary(ctx: RequestContext): CaptureSummary {
  return {
    id: ctx.id,
    startedAt: ctx.startedAt,
    method: ctx.method,
    url: ctx.url,
    host: ctx.host,
    path: ctx.path,
    isHttps: ctx.isHttps,
    statusCode: ctx.statusCode,
    isWebSocket: ctx.isWebSocket,
    error: ctx.error,
    timing: ctx.timing,
    matchedRules: ctx.matchedRules.map((rule) => rule.raw),
    reqBodySize: ctx.reqBody?.length ?? 0,
    resBodySize: ctx.resBody?.length ?? 0,
    mimeType: ctx.resHeaders['content-type'] || ctx.reqHeaders['content-type'] || ''
  };
}

function bodyText(body: Buffer | null): string {
  if (!body) return '';
  const text = body.subarray(0, MAX_BODY).toString('utf8');
  return body.length > MAX_BODY ? `${text}\n… (truncated)` : text;
}

export class CaptureStore {
  private readonly items: RequestContext[] = [];
  private readonly index = new Map<string, RequestContext>();

  constructor(private readonly max = 500) {}

  push(ctx: RequestContext): void {
    this.items.push(ctx);
    this.index.set(ctx.id, ctx);
    while (this.items.length > this.max) {
      const removed = this.items.shift();
      if (removed) this.index.delete(removed.id);
    }
  }

  /** 最新在前 */
  list(limit = 100): RequestContext[] {
    return this.items.slice(-limit).reverse();
  }

  /** 按关键字过滤（URL / 方法 / 状态码 / 命中规则 / 错误） */
  filter(query: string, limit = 200): RequestContext[] {
    const keyword = query.trim().toLowerCase();
    const source = keyword ? this.items.filter((ctx) => matchesQuery(ctx, keyword)) : this.items;
    return source.slice(-limit).reverse();
  }

  get(id: string): RequestContext | undefined {
    return this.index.get(id);
  }

  remove(id: string): boolean {
    const target = this.index.get(id);
    if (!target) return false;
    this.index.delete(id);
    const position = this.items.indexOf(target);
    if (position >= 0) this.items.splice(position, 1);
    return true;
  }

  listJson(limit = 100): CaptureJson[] {
    return this.list(limit).map(captureToJson);
  }

  clear(): void {
    this.items.length = 0;
    this.index.clear();
  }

  get size(): number {
    return this.items.length;
  }
}

function matchesQuery(ctx: RequestContext, keyword: string): boolean {
  if (ctx.url.toLowerCase().includes(keyword)) return true;
  if (ctx.method.toLowerCase() === keyword) return true;
  if (String(ctx.statusCode) === keyword) return true;
  if (ctx.matchedRules.some((rule) => rule.raw.toLowerCase().includes(keyword))) return true;
  if (ctx.error?.toLowerCase().includes(keyword)) return true;
  return false;
}
