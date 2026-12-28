/**
 * 把抓包记录导出为 HAR 1.2 格式，可直接导入 Chrome DevTools / Charles 分析。
 * @module core/har
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { RequestContext } from '../types';
import { decodeCaptureBody, decodeCaptureBodyAsync } from './capture-body';
import type { DecodedBody } from './capture-body';

/**
 * 版本号唯一由 package.json 提供；源码、库 dist 与 VS Code CJS bundle 的目录不同，依次尝试。
 * 注意：不能在模块顶层调用 createRequire(import.meta.url)——esbuild 打成 CJS 后 import.meta
 * 是空对象，createRequire(undefined) 会在模块加载时抛错，导致整个扩展激活失败。
 */
const FALLBACK_VERSION = '0.1.1';
let cachedVersion: string | undefined;

function moduleDir(): string {
  try {
    const url = (import.meta as unknown as { url?: string }).url;
    if (url) return path.dirname(fileURLToPath(url));
  } catch {
    // CJS bundle 下 import.meta 被替换为空对象
  }
  // esbuild 的 CJS 输出里 __filename 可用，作为 ESM 之外的兜底
  if (typeof __filename === 'string') return path.dirname(__filename);
  return process.cwd();
}

export function getVersion(): string {
  if (cachedVersion) return cachedVersion;
  const dir = moduleDir();
  for (const candidate of [
    path.resolve(dir, '../package.json'),
    path.resolve(dir, '../../package.json'),
    path.resolve(dir, 'package.json')
  ]) {
    try {
      const pkg = JSON.parse(fs.readFileSync(candidate, 'utf8')) as { version?: unknown };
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
    content: { size: number; mimeType: string; compression?: number; text?: string; comment?: string };
    redirectURL: string;
    headersSize: number;
    bodySize: number;
  };
  cache: Record<string, never>;
  timings: { dns: number; connect: number; send: number; wait: number; receive: number };
  comment?: string;
}

const MAX_HAR_TEXT = 64 * 1024;

function toHeaders(record: Record<string, string>): HarHeader[] {
  return Object.entries(record).map(([name, value]) => ({ name, value }));
}

function isTextLike(mime: string): boolean {
  if (!mime) return true;
  return /^(text\/|application\/(json|javascript|xml|x-www-form-urlencoded|graphql))/i.test(mime);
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

function buildHarEntry(ctx: RequestContext, requestDecoded: DecodedBody, responseDecoded: DecodedBody): HarEntry {
  const reqMime = ctx.reqHeaders['content-type'] || '';
  const resMime = ctx.resHeaders['content-type'] || '';
  const duration = ctx.timing.duration ?? 0;
  const wait = ctx.timing.firstByte ?? duration;
  const reqWire = ctx.reqBody?.length ?? 0;
  const resWire = ctx.resBody?.length ?? 0;
  const resDecodedSize = responseDecoded.size ?? resWire;
  const requestText = isTextLike(reqMime) && reqWire ? requestDecoded.text : undefined;
  const responseText = isTextLike(resMime) && resWire ? responseDecoded.text : undefined;
  const comments = [
    ctx.error ? `jproxy error: ${ctx.error}` : '',
    requestDecoded.truncated || responseDecoded.truncated ? 'body truncated' : ''
  ]
    .filter(Boolean)
    .join('; ');

  return {
    startedDateTime: new Date(ctx.startedAt).toISOString(),
    time: duration,
    request: {
      method: ctx.method,
      url: safeUrl(ctx.url, ctx.isHttps),
      httpVersion: ctx.httpVersion,
      // HAR 保留线上原始头（含 content-encoding / content-length），与 bodySize 一致
      headers: toHeaders(ctx.reqHeaders),
      queryString: queryStringOf(ctx.url),
      ...(requestText !== undefined ? { postData: { mimeType: reqMime, text: requestText } } : {}),
      headersSize: -1,
      bodySize: reqWire
    },
    response: {
      status: ctx.statusCode,
      statusText: ctx.statusMessage || '',
      httpVersion: ctx.httpVersion,
      headers: toHeaders(ctx.resHeaders),
      content: {
        // HAR 规范：content.size 为解压后内容长度，bodySize 为线上接收长度
        size: resDecodedSize,
        mimeType: resMime || 'application/octet-stream',
        ...(resWire > resDecodedSize ? { compression: resWire - resDecodedSize } : {}),
        ...(responseText !== undefined ? { text: responseText } : {}),
        ...(responseDecoded.truncated ? { comment: 'body truncated' } : {})
      },
      redirectURL: ctx.resHeaders.location || '',
      headersSize: -1,
      bodySize: resWire
    },
    cache: {},
    timings: {
      dns: ctx.timing.dns ?? -1,
      connect: ctx.timing.connect ?? -1,
      send: 0,
      wait,
      receive: Math.max(0, duration - wait)
    },
    ...(comments ? { comment: comments } : {})
  };
}

/** 单条记录 → HAR entry（同步版本） */
export function toHarEntry(ctx: RequestContext): HarEntry {
  return buildHarEntry(
    ctx,
    decodeCaptureBody(ctx.reqBody, ctx.reqHeaders, MAX_HAR_TEXT),
    decodeCaptureBody(ctx.resBody, ctx.resHeaders, MAX_HAR_TEXT)
  );
}

/** 多条记录 → HAR 文档（同步版本） */
export function toHar(entries: RequestContext[], creator = 'jproxy', preserveOrder = false): string {
  const ordered = preserveOrder ? entries.slice() : entries.slice().sort((a, b) => a.startedAt - b.startedAt);
  return JSON.stringify(
    {
      log: {
        version: '1.2',
        creator: { name: creator, version: getVersion() },
        entries: ordered.map(toHarEntry)
      }
    },
    null,
    2
  );
}

/** 异步导出：解压不阻塞事件循环，并周期性让出控制权 */
export async function toHarAsync(entries: RequestContext[], creator = 'jproxy', preserveOrder = false): Promise<string> {
  const ordered = preserveOrder ? entries.slice() : entries.slice().sort((a, b) => a.startedAt - b.startedAt);
  const harEntries: HarEntry[] = [];
  for (let i = 0; i < ordered.length; i += 1) {
    const ctx = ordered[i];
    const [requestDecoded, responseDecoded] = await Promise.all([
      decodeCaptureBodyAsync(ctx.reqBody, ctx.reqHeaders, MAX_HAR_TEXT),
      decodeCaptureBodyAsync(ctx.resBody, ctx.resHeaders, MAX_HAR_TEXT)
    ]);
    harEntries.push(buildHarEntry(ctx, requestDecoded, responseDecoded));
    if (i % 16 === 15) await new Promise<void>((resolve) => setImmediate(resolve));
  }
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
