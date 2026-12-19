/**
 * 把抓包记录导出为 HAR 1.2 格式，可直接导入 Chrome DevTools / Charles 分析。
 * @module core/har
 */

import { createRequire } from 'node:module';
import type { RequestContext } from '../types';

/**
 * 版本号唯一由根 package.json 提供；dist 和 src 运行时目录不同，所以依次尝试。
 * 仅在 package.json 不可读（例如裁剪后的发布包）时回退到常量。
 */
const requireFromModule = createRequire(import.meta.url);
const FALLBACK_VERSION = '0.1.1';
let cachedVersion: string | undefined;

export function getVersion(): string {
  if (cachedVersion) return cachedVersion;
  for (const specifier of ['../package.json', '../../package.json', './package.json']) {
    try {
      const pkg = requireFromModule(specifier) as { version?: unknown };
      if (typeof pkg.version === 'string' && pkg.version) {
        cachedVersion = pkg.version;
        return cachedVersion;
      }
    } catch {
      // Try the next candidate.
    }
  }
  cachedVersion = FALLBACK_VERSION;
  return cachedVersion;
}

interface HarHeader {
  name: string;
  value: string;
}

interface HarEntry {
  startedDateTime: string;
  time: number;
  request: {
    method: string;
    url: string;
    httpVersion: string;
    headers: HarHeader[];
    queryString: Array<{ name: string; value: string }>;
    postData?: { mimeType: string; text: string };
    headersSize: number;
    bodySize: number;
  };
  response: {
    status: number;
    statusText: string;
    httpVersion: string;
    headers: HarHeader[];
    content: { size: number; mimeType: string; text?: string };
    redirectURL: string;
    headersSize: number;
    bodySize: number;
  };
  cache: Record<string, never>;
  timings: { dns: number; connect: number; send: number; wait: number; receive: number };
  comment?: string;
}

const MAX_TEXT = 64 * 1024;

function toHeaders(record: Record<string, string>): HarHeader[] {
  return Object.entries(record).map(([name, value]) => ({ name, value }));
}

function isTextLike(mime: string): boolean {
  if (!mime) return true;
  return /^(text\/|application\/(json|javascript|xml|x-www-form-urlencoded|graphql))/i.test(mime);
}

function bodyText(body: Buffer | null, mime: string): string | undefined {
  if (!body || !body.length || !isTextLike(mime)) return undefined;
  return body.subarray(0, MAX_TEXT).toString('utf8');
}

function queryStringOf(url: string): Array<{ name: string; value: string }> {
  try {
    return Array.from(new URL(url).searchParams.entries()).map(([name, value]) => ({ name, value }));
  } catch {
    return [];
  }
}

function safeUrl(raw: string, https: boolean): string {
  if (/^https?:\/\//i.test(raw)) return raw;
  return `${https ? 'https' : 'http'}://${raw}`;
}

/** 单条记录 → HAR entry */
export function toHarEntry(ctx: RequestContext): HarEntry {
  const reqMime = ctx.reqHeaders['content-type'] || '';
  const resMime = ctx.resHeaders['content-type'] || '';
  const duration = ctx.timing.duration ?? 0;
  const wait = ctx.timing.firstByte ?? duration;
  const requestText = bodyText(ctx.reqBody, reqMime);
  const responseText = bodyText(ctx.resBody, resMime);

  return {
    startedDateTime: new Date(ctx.startedAt).toISOString(),
    time: duration,
    request: {
      method: ctx.method,
      url: safeUrl(ctx.url, ctx.isHttps),
      httpVersion: ctx.httpVersion,
      headers: toHeaders(ctx.reqHeaders),
      queryString: queryStringOf(ctx.url),
      ...(requestText !== undefined ? { postData: { mimeType: reqMime, text: requestText } } : {}),
      headersSize: -1,
      bodySize: ctx.reqBody?.length ?? 0
    },
    response: {
      status: ctx.statusCode,
      statusText: ctx.statusMessage || '',
      httpVersion: ctx.httpVersion,
      headers: toHeaders(ctx.resHeaders),
      content: {
        size: ctx.resBody?.length ?? 0,
        mimeType: resMime || 'application/octet-stream',
        ...(responseText !== undefined ? { text: responseText } : {})
      },
      redirectURL: ctx.resHeaders.location || '',
      headersSize: -1,
      bodySize: ctx.resBody?.length ?? 0
    },
    cache: {},
    timings: {
      dns: ctx.timing.dns ?? -1,
      connect: ctx.timing.connect ?? -1,
      send: 0,
      wait,
      receive: Math.max(0, duration - wait)
    },
    ...(ctx.error ? { comment: `jproxy error: ${ctx.error}` } : {})
  };
}

/** 多条记录 → HAR 文档 */
export function toHar(entries: RequestContext[], creator = 'jproxy', preserveOrder = false): string {
  const harEntries = (preserveOrder
    ? entries.slice()
    : entries.slice().sort((a, b) => a.startedAt - b.startedAt)
  ).map(toHarEntry);
  return JSON.stringify(
    {
      log: {
        version: '1.2',
        creator: { name: creator, version: getVersion() },
        entries: harEntries
      }
    },
    null,
    2
  );
}
