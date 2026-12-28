/** 抓包正文解码：自动解压 gzip/deflate/br 并按 charset 解码 @module core/capture-body */

import zlib from 'node:zlib';
import { promisify } from 'node:util';

const MAX_DECOMPRESSED = 4 * 1024 * 1024;
const MAX_TEXT_BYTES = 256 * 1024;
const MAX_BINARY_BYTES = 1024 * 1024;
const ZLIB_OPTIONS = { maxOutputLength: MAX_DECOMPRESSED };

const gunzipAsync = promisify(zlib.gunzip);
const inflateAsync = promisify(zlib.inflate);
const inflateRawAsync = promisify(zlib.inflateRaw);
const brotliDecompressAsync = promisify(zlib.brotliDecompress);

export interface DecodedBody {
  /** 解码后的文本（文本类正文），二进制时为空 */
  text: string;
  /** 展示用请求头：完整解压后移除 content-encoding 并同步已有 content-length */
  headers: Record<string, string>;
  /** 实际解压掉的编码（如 gzip） */
  encoding?: string;
  /** 实际使用的字符集 */
  charset?: string;
  /** 二进制内容的 base64（供图片预览等使用），文本类型为空 */
  base64?: string;
  isBinary?: boolean;
  /** 正文超出展示上限而被截断 */
  truncated?: boolean;
  /** 解压后的完整字节数（用于 HAR 等导出保持尺寸一致） */
  size?: number;
}

const TEXT_MIME =
  /^(text\/|application\/(json|javascript|ecmascript|xml|x-www-form-urlencoded|graphql)|[\w.+-]+\/(json|xml)|[\w.+-]+\+json|[\w.+-]+\+xml)/i;

function encodingsOf(headers: Record<string, string>): string[] {
  return (headers['content-encoding'] || '')
    .split(',')
    .map((item) => item.trim().toLowerCase().split(';')[0])
    .filter(Boolean);
}

function decompressSync(body: Buffer, token: string): Buffer | undefined {
  try {
    switch (token) {
      case 'gzip':
      case 'x-gzip':
        return zlib.gunzipSync(body, ZLIB_OPTIONS);
      case 'deflate':
        // 部分服务器返回裸 deflate 流（无 zlib 头），先按 zlib 再回退 raw
        try {
          return zlib.inflateSync(body, ZLIB_OPTIONS);
        } catch {
          return zlib.inflateRawSync(body, ZLIB_OPTIONS);
        }
      case 'br':
        return zlib.brotliDecompressSync(body, ZLIB_OPTIONS);
      default:
        return undefined;
    }
  } catch {
    return undefined;
  }
}

async function decompressAsync(body: Buffer, token: string): Promise<Buffer | undefined> {
  try {
    switch (token) {
      case 'gzip':
      case 'x-gzip':
        return await gunzipAsync(body, ZLIB_OPTIONS);
      case 'deflate':
        try {
          return await inflateAsync(body, ZLIB_OPTIONS);
        } catch {
          return await inflateRawAsync(body, ZLIB_OPTIONS);
        }
      case 'br':
        return await brotliDecompressAsync(body, ZLIB_OPTIONS);
      default:
        return undefined;
    }
  } catch {
    return undefined;
  }
}

function displayHeaders(
  headers: Record<string, string>,
  data: Buffer,
  encodings: string[],
  complete: boolean
): Record<string, string> {
  const result = { ...headers };
  // 只有整条编码链都解压成功才移除 content-encoding，否则展示头与字节仍然一致
  if (complete && encodings.length) {
    delete result['content-encoding'];
    // 原本无 content-length（如 chunked）时不凭空添加
    if (Object.prototype.hasOwnProperty.call(headers, 'content-length')) {
      result['content-length'] = String(data.length);
    }
  }
  return result;
}

function decodeCharset(buffer: Buffer, contentType: string): { text: string; charset: string } {
  const match = /charset\s*=\s*"?([^";\s]+)"?/i.exec(contentType || '');
  const charset = match ? match[1].trim() : 'utf-8';
  try {
    return { text: new TextDecoder(charset, { fatal: false }).decode(buffer), charset };
  } catch {
    return { text: buffer.toString('utf8'), charset: 'utf-8' };
  }
}

function finalize(
  data: Buffer,
  headers: Record<string, string>,
  resultHeaders: Record<string, string>,
  encodings: string[],
  encoding: string,
  complete: boolean,
  maxBytes: number,
  maxBinaryBytes: number
): DecodedBody {
  const mime = (headers['content-type'] || '').split(';')[0].trim();
  const binary = mime ? /^image\//i.test(mime) || !TEXT_MIME.test(mime) : data.subarray(0, 1024).includes(0);
  const limit = binary ? Math.max(maxBytes, maxBinaryBytes) : maxBytes;
  const truncated = data.length > limit;
  const chunk = truncated ? data.subarray(0, limit) : data;
  const meta = {
    headers: resultHeaders,
    size: data.length,
    ...(complete && encodings.length ? { encoding: encoding.trim() } : {}),
    ...(truncated ? { truncated: true } : {})
  };
  if (binary) {
    return { text: '', base64: chunk.toString('base64'), isBinary: true, ...meta };
  }
  const { text, charset } = decodeCharset(chunk, headers['content-type'] || '');
  // 不在正文中追加截断标记，避免污染 HAR / JSON 导出；由 truncated 字段告知 UI
  return { text, charset, ...meta };
}

/** 仅用于抓包展示/导出，不修改代理实际转发给客户端的原始字节（同步版本） */
export function decodeCaptureBody(
  body: Buffer | null | undefined,
  headers: Record<string, string> = {},
  maxBytes = MAX_TEXT_BYTES,
  maxBinaryBytes = MAX_BINARY_BYTES
): DecodedBody {
  const resultHeaders = { ...headers };
  if (!body || !body.length) return { text: '', headers: resultHeaders };

  const encodings = encodingsOf(headers);
  let data = body;
  let complete = encodings.length === 0;
  for (let i = encodings.length - 1; i >= 0; i -= 1) {
    const decoded = decompressSync(data, encodings[i]);
    if (!decoded) break;
    data = decoded;
    if (i === 0) complete = true;
  }
  return finalize(
    data,
    headers,
    displayHeaders(headers, data, encodings, complete),
    encodings,
    headers['content-encoding'] || '',
    complete,
    maxBytes,
    maxBinaryBytes
  );
}

/** 异步版本：解压不阻塞代理与管理 API 的共享事件循环（用于详情/导出热路径） */
export async function decodeCaptureBodyAsync(
  body: Buffer | null | undefined,
  headers: Record<string, string> = {},
  maxBytes = MAX_TEXT_BYTES,
  maxBinaryBytes = MAX_BINARY_BYTES
): Promise<DecodedBody> {
  const resultHeaders = { ...headers };
  if (!body || !body.length) return { text: '', headers: resultHeaders };

  const encodings = encodingsOf(headers);
  let data = body;
  let complete = encodings.length === 0;
  for (let i = encodings.length - 1; i >= 0; i -= 1) {
    const decoded = await decompressAsync(data, encodings[i]);
    if (!decoded) break;
    data = decoded;
    if (i === 0) complete = true;
  }
  return finalize(
    data,
    headers,
    displayHeaders(headers, data, encodings, complete),
    encodings,
    headers['content-encoding'] || '',
    complete,
    maxBytes,
    maxBinaryBytes
  );
}
