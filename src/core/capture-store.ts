/** 抓包记录环形缓冲区 @module core/capture-store */

import type { RequestContext } from '../types';
import { isManagementAuthority } from './util';
import { filterCaptureItems } from '../ui/capture-filter';

// 过滤逻辑本身与 DOM/Node 无关，放在 ui/capture-filter 供浏览器与 core 共用；此处重导出保持 core API。
export {
  filterCaptureItems,
  matchesCaptureFilter,
  parseCaptureFilter
} from '../ui/capture-filter';
export type { CaptureFilterField, CaptureFilterTerm, CaptureFilterView } from '../ui/capture-filter';

/** 抓包上下文是否指向当前管理站点：这类请求应被排除，避免控制台自身流量污染列表。 */
export function isManagementCapture(ctx: RequestContext, managePort: number): boolean {
  if (!managePort) return false;
  try {
    return isManagementAuthority(new URL(ctx.url).host, managePort);
  } catch {
    return isManagementAuthority(ctx.host, managePort);
  }
}

export type CaptureJson = Omit<RequestContext, 'reqBody' | 'resBody' | 'matchedRules'> & {
  reqBody: string;
  resBody: string;
  matchedRules: string[];
};

/** 列表用的轻量摘要，不含 body */
export type CaptureSummary = Pick<
  RequestContext,
  | 'id'
  | 'startedAt'
  | 'method'
  | 'url'
  | 'host'
  | 'path'
  | 'isHttps'
  | 'statusCode'
  | 'isWebSocket'
  | 'error'
  | 'timing'
  | 'httpVersion'
  | 'remoteIp'
  | 'clientPort'
  | 'targetIp'
  | 'targetPort'
  | 'upstreamUrl'
  | 'upstreamProxy'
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
    httpVersion: ctx.httpVersion,
    remoteIp: ctx.remoteIp,
    clientPort: ctx.clientPort,
    targetIp: ctx.targetIp,
    targetPort: ctx.targetPort,
    upstreamUrl: ctx.upstreamUrl,
    upstreamProxy: ctx.upstreamProxy,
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

export type CaptureStoreEventType = 'push' | 'remove' | 'clear' | 'pause';
export interface CaptureStoreEvent {
  type: CaptureStoreEventType;
  total: number;
  paused: boolean;
}

export class CaptureStore {
  private readonly items: RequestContext[] = [];
  private readonly index = new Map<string, RequestContext>();
  private readonly subscribers = new Set<(event: CaptureStoreEvent) => void>();
  private paused = false;

  constructor(private readonly max = 500) {}

  /** 暂停后丢弃新抓包（已有记录保留），供管理 API 与 UI 共享同一开关。 */
  setPaused(next: boolean): void {
    if (this.paused === next) return;
    this.paused = next;
    this.notify('pause');
  }

  get isPaused(): boolean {
    return this.paused;
  }

  /** 订阅抓包变化，用于 SSE / 宿主推送；返回取消订阅函数。 */
  subscribe(listener: (event: CaptureStoreEvent) => void): () => void {
    this.subscribers.add(listener);
    return () => this.subscribers.delete(listener);
  }

  private notify(type: CaptureStoreEventType): void {
    const event: CaptureStoreEvent = { type, total: this.items.length, paused: this.paused };
    for (const listener of Array.from(this.subscribers)) listener(event);
  }

  push(ctx: RequestContext): void {
    if (this.paused) return;
    this.items.push(ctx);
    this.index.set(ctx.id, ctx);
    while (this.items.length > this.max) {
      const removed = this.items.shift();
      if (removed) this.index.delete(removed.id);
    }
    this.notify('push');
  }

  /** 最新在前 */
  list(limit = 100): RequestContext[] {
    return this.items.slice(-limit).reverse();
  }

  /**
   * 按关键字与结构化字段过滤（见 parseCaptureFilter）；原有纯关键字行为保持不变。
   * rule 为规则原文时只保留命中该规则的记录（按 raw 精确匹配，避免同名子串误伤）。
   */
  filter(query: string, limit = 200, rule?: string): RequestContext[] {
    const targetRule = rule?.trim();
    return filterCaptureItems(
      this.items.filter((ctx) => !targetRule || ctx.matchedRules.some((matched) => matched.raw === targetRule)),
      query,
      limit
    );
  }

  get(id: string): RequestContext | undefined {
    return this.index.get(id);
  }

  /** 按 id 列表取回抓包（保持传入顺序，忽略已淘汰的 id） */
  pick(ids: string[]): RequestContext[] {
    return ids.map((id) => this.index.get(id)).filter((ctx): ctx is RequestContext => !!ctx);
  }

  remove(id: string): boolean {
    const target = this.index.get(id);
    if (!target) return false;
    this.index.delete(id);
    const position = this.items.indexOf(target);
    if (position >= 0) this.items.splice(position, 1);
    this.notify('remove');
    return true;
  }

  listJson(limit = 100): CaptureJson[] {
    return this.list(limit).map(captureToJson);
  }

  clear(): void {
    this.items.length = 0;
    this.index.clear();
    this.notify('clear');
  }

  get size(): number {
    return this.items.length;
  }
}
