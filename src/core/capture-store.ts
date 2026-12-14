/** 抓包记录环形缓冲区 @module core/capture-store */

import type { RequestContext } from '../types';

export type CaptureJson = Omit<RequestContext, 'reqBody' | 'resBody' | 'matchedRules'> & {
  reqBody: string;
  resBody: string;
  matchedRules: string[];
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

function bodyText(body: Buffer | null): string {
  if (!body) return '';
  const text = body.subarray(0, MAX_BODY).toString('utf8');
  return body.length > MAX_BODY ? `${text}\n… (truncated)` : text;
}

export class CaptureStore {
  private readonly items: RequestContext[] = [];

  constructor(private readonly max = 500) {}

  push(ctx: RequestContext): void {
    this.items.push(ctx);
    if (this.items.length > this.max) this.items.splice(0, this.items.length - this.max);
  }

  /** 最新在前 */
  list(limit = 100): RequestContext[] {
    return this.items.slice(-limit).reverse();
  }

  listJson(limit = 100): CaptureJson[] {
    return this.list(limit).map(captureToJson);
  }

  clear(): void {
    this.items.length = 0;
  }

  get size(): number {
    return this.items.length;
  }
}
