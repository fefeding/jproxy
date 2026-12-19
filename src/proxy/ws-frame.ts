/**
 * RFC6455 WebSocket 帧编解码与抓包钩子。
 * direction 以目标服务器为参照：in = 客户端 -> 上游，out = 上游 -> 客户端。
 * @module proxy/ws-frame
 */

import { createHash } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import type { Duplex } from 'node:stream';
import type { RequestContext } from '../types';

/** 以目标服务器为参照的帧方向 */
export type WsDirection = 'in' | 'out';

/** RFC6455 操作码 */
export type WsOpcode = 0x0 | 0x1 | 0x2 | 0x3 | 0x4 | 0x5 | 0x6 | 0x7 | 0x8 | 0x9 | 0xa | 0xb | 0xc | 0xd | 0xe | 0xf;

/** 抓包记录：length 为原始 payload 字节数，text 为解码后的文本分片（文本帧/文本续帧） */
export interface WsFrameRecord {
  direction: WsDirection;
  opcode: number;
  length: number;
  text?: string;
}

/** 由规则/插件设置的文本改写钩子；返回的新文本会按原掩码重新编码 */
export type WsRewriteHook = (direction: WsDirection, text: string) => string;

/** WebSocket 握手校验使用的固定 GUID */
export const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

/** 计算 Sec-WebSocket-Accept，便于测试与握手校验 */
export function wsAccept(key: string): string {
  return createHash('sha1').update(`${key}${WS_GUID}`).digest('base64');
}

/** 读取 context 中由规则/插件设置的改写钩子 */
export function wsRewriteFor(ctx: RequestContext): WsRewriteHook | undefined {
  const hook = ctx.meta.wsRewrite;
  return typeof hook === 'function' ? (hook as WsRewriteHook) : undefined;
}

/** 确保 ctx.meta.wsFrames 存在并返回可写数组 */
export function wsFramesFor(ctx: RequestContext): WsFrameRecord[] {
  if (!Array.isArray(ctx.meta.wsFrames)) ctx.meta.wsFrames = [];
  return ctx.meta.wsFrames as WsFrameRecord[];
}

interface ParsedFrame {
  fin: boolean;
  rsv: number;
  opcode: WsOpcode;
  masked: boolean;
  mask?: Buffer;
  payload: Buffer;
}

interface FragmentState {
  decoder?: StringDecoder;
  fragmented: boolean;
}

export interface WsFrameTapOptions {
  /** 正向代理 upgrade 时首个 out 数据包仍含 HTTP 101 响应头，需要原样放行 */
  skipHttpResponse?: boolean;
  onLog?: (message: string) => void;
}

/** 单方向未成帧字节 / 声明帧长上限；超限退化为 raw 透传，避免恶意大帧耗尽内存 */
const MAX_PENDING_BYTES = 8 * 1024 * 1024;
/** 升级响应头上限；超过即放弃帧解析并原样放行 */
const MAX_HANDSHAKE_BYTES = 64 * 1024;
/** 单个抓包上下文最多保留的帧记录数 */
const MAX_FRAME_RECORDS = 2000;

function encodeFrame(
  fin: boolean,
  rsv: number,
  opcode: WsOpcode,
  masked: boolean,
  mask: Buffer | undefined,
  payload: Buffer
): Buffer {
  const length = payload.length;
  let header: Buffer;
  let offset: number;
  if (length < 126) {
    header = Buffer.alloc(2 + (masked ? 4 : 0));
    header[1] = (masked ? 0x80 : 0) | length;
    offset = 2;
  } else if (length <= 0xffff) {
    header = Buffer.alloc(4 + (masked ? 4 : 0));
    header[1] = (masked ? 0x80 : 0) | 126;
    header.writeUInt16BE(length, 2);
    offset = 4;
  } else {
    header = Buffer.alloc(10 + (masked ? 4 : 0));
    header[1] = (masked ? 0x80 : 0) | 127;
    header.writeBigUInt64BE(BigInt(length), 2);
    offset = 10;
  }
  header[0] = (fin ? 0x80 : 0) | (rsv & 0x70) | opcode;
  if (masked && mask) mask.copy(header, offset);
  if (!masked || !mask) return Buffer.concat([header, payload]);
  const encoded = Buffer.from(payload);
  for (let i = 0; i < encoded.length; i++) encoded[i] ^= mask[i % 4];
  return Buffer.concat([header, encoded]);
}

/**
 * 增量帧 tap：每个方向的字节流可分包喂入，只有完整帧才会被重写并输出。
 * 二进制与控制帧保持原样；文本帧/文本续帧按 UTF-8 分片解码后交给 hook。
 */
export class WebSocketFrameTap {
  private readonly ctx: RequestContext;
  private readonly onLog?: (message: string) => void;
  private readonly rewrite?: WsRewriteHook;
  private readonly skipHttpResponse: boolean;
  private readonly pending: Record<WsDirection, Buffer> = { in: Buffer.alloc(0), out: Buffer.alloc(0) };
  private handshakeBuffer: Buffer = Buffer.alloc(0);
  private readonly fragmented: Record<WsDirection, FragmentState> = {
    in: { fragmented: false },
    out: { fragmented: false }
  };
  private readonly disabled: Record<WsDirection, boolean> = { in: false, out: false };
  private handshakeDone = false;
  private frameRecordsCapped = false;

  constructor(ctx: RequestContext, options: WsFrameTapOptions = {}) {
    this.ctx = ctx;
    this.onLog = options.onLog;
    this.rewrite = wsRewriteFor(ctx);
    this.skipHttpResponse = !!options.skipHttpResponse;
    wsFramesFor(ctx);
  }

  /** 消费一个 TCP 数据块，返回可以发给对端的字节（可能是空） */
  consume(direction: WsDirection, chunk: Buffer): Buffer {
    if (!chunk.length) return chunk;
    if (direction === 'out' && this.skipHttpResponse && !this.handshakeDone) {
      this.handshakeBuffer = this.handshakeBuffer.length
        ? Buffer.concat([this.handshakeBuffer, chunk])
        : chunk;
      if (this.handshakeBuffer.length > MAX_HANDSHAKE_BYTES) {
        const passthrough = this.handshakeBuffer;
        this.handshakeBuffer = Buffer.alloc(0);
        this.handshakeDone = true;
        this.disabled.out = true;
        this.onLog?.('[ws] upgrade response header too large; passing bytes through');
        return passthrough;
      }
      const end = this.handshakeBuffer.indexOf('\r\n\r\n');
      if (end === -1) return Buffer.alloc(0);
      const header = this.handshakeBuffer.subarray(0, end + 4);
      const rest = this.handshakeBuffer.subarray(end + 4);
      this.handshakeBuffer = Buffer.alloc(0);
      this.handshakeDone = true;
      // 非 101 响应可能是错误页面，不能当 WebSocket 帧改写
      const status = /^HTTP\/\d+(?:\.\d+)?\s+(\d{3})/.exec(header.toString('latin1'));
      if (!status || Number(status[1]) !== 101) {
        this.disabled.out = true;
        return Buffer.concat([header, rest]);
      }
      return Buffer.concat([header, this.consumeFrames(direction, rest)]);
    }
    return this.consumeFrames(direction, chunk);
  }

  private consumeFrames(direction: WsDirection, chunk: Buffer): Buffer {
    if (this.disabled[direction]) return chunk;
    if (this.pending[direction].length + chunk.length > MAX_PENDING_BYTES) {
      const passthrough = this.pending[direction].length
        ? Buffer.concat([this.pending[direction], chunk])
        : chunk;
      this.pending[direction] = Buffer.alloc(0);
      this.disabled[direction] = true;
      this.onLog?.(`[ws] ${direction} buffer exceeds ${MAX_PENDING_BYTES} bytes; passing bytes through`);
      return passthrough;
    }
    const pending = this.pending[direction].length
      ? Buffer.concat([this.pending[direction], chunk])
      : chunk;
    const output: Buffer[] = [];
    let cursor = 0;
    while (pending.length - cursor >= 2) {
      const first = pending[cursor];
      const second = pending[cursor + 1];
      const masked = (second & 0x80) !== 0;
      let length = second & 0x7f;
      let offset = 2;
      if (length === 126) {
        if (pending.length - cursor < 4) break;
        length = pending.readUInt16BE(cursor + 2);
        offset = 4;
      } else if (length === 127) {
        if (pending.length - cursor < 10) break;
        const wide = pending.readBigUInt64BE(cursor + 2);
        if (wide > BigInt(MAX_PENDING_BYTES)) {
          this.disabled[direction] = true;
          this.onLog?.(`[ws] ${direction} frame too large; passing bytes through`);
          output.push(pending.subarray(cursor));
          cursor = pending.length;
          break;
        }
        length = Number(wide);
        offset = 10;
      }
      const headerSize = offset + (masked ? 4 : 0);
      const total = headerSize + length;
      if (pending.length - cursor < total) break;
      const mask = masked ? pending.subarray(cursor + offset, cursor + offset + 4) : undefined;
      const payload = Buffer.from(pending.subarray(cursor + headerSize, cursor + total));
      if (mask) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
      cursor += total;
      const frame: ParsedFrame = {
        fin: (first & 0x80) !== 0,
        rsv: first & 0x70,
        opcode: (first & 0x0f) as WsOpcode,
        masked,
        mask,
        payload
      };
      output.push(this.processFrame(direction, frame));
    }
    this.pending[direction] = pending.subarray(cursor);
    return output.length ? Buffer.concat(output) : Buffer.alloc(0);
  }

  private processFrame(direction: WsDirection, frame: ParsedFrame): Buffer {
    const { opcode, payload, fin } = frame;
    const state = this.fragmented[direction];
    let text: string | undefined;
    let rewritten = false;

    if (opcode === 0x1) {
      state.decoder = new StringDecoder('utf8');
      state.fragmented = !fin;
      text = state.decoder.write(payload);
      if (fin) text += state.decoder.end();
    } else if (opcode === 0x0 && state.fragmented && state.decoder) {
      text = state.decoder.write(payload);
      if (fin) {
        text += state.decoder.end();
        state.fragmented = false;
        state.decoder = undefined;
      }
    }

    const originalText = text;
    if (text !== undefined && this.rewrite) {
      try {
        const next = this.rewrite(direction, text);
        if (typeof next === 'string') {
          rewritten = next !== text;
          text = next;
        }
      } catch (err) {
        this.onLog?.(`[ws] rewrite hook failed: ${(err as Error).message}`);
      }
    }

    const record: WsFrameRecord = { direction, opcode, length: payload.length };
    // 抓包保留原始文本，log 里的 rewritten 标记说明已改写后再发给对端
    if (originalText !== undefined) record.text = originalText;
    const records = wsFramesFor(this.ctx);
    if (records.length < MAX_FRAME_RECORDS) records.push(record);
    else if (!this.frameRecordsCapped) {
      this.frameRecordsCapped = true;
      this.onLog?.(`[ws] frame records capped at ${MAX_FRAME_RECORDS}`);
    }
    this.onLog?.(
      `[ws] ${direction} opcode=${opcode} length=${payload.length}${text === undefined ? '' : ` text=${JSON.stringify(text.slice(0, 80))}`}${rewritten ? ' rewritten' : ''}`
    );

    if (!rewritten || text === undefined) {
      return encodeFrame(fin, frame.rsv, opcode, frame.masked, frame.mask, payload);
    }
    return encodeFrame(fin, frame.rsv, opcode, frame.masked, frame.mask, Buffer.from(text, 'utf8'));
  }
}

/** 解析握手响应头；状态码、Upgrade / Connection 与 Accept 均做校验 */
export function validateWebSocketUpgrade(headerText: string, requestKey?: string): void {
  const lines = headerText.split('\r\n');
  const status = /^HTTP\/\d+(?:\.\d+)?\s+(\d{3})/.exec(lines[0] || '');
  if (!status || Number(status[1]) !== 101) {
    throw new Error(`upstream WebSocket upgrade returned ${status ? status[1] : 'an invalid response'} instead of 101`);
  }
  const headers: Record<string, string> = {};
  for (const line of lines.slice(1)) {
    const colon = line.indexOf(':');
    if (colon === -1) continue;
    headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
  }
  if (!/websocket/i.test(headers.upgrade || '')) {
    throw new Error('upstream 101 response missing websocket Upgrade header');
  }
  if (!/upgrade/i.test(headers.connection || '')) {
    throw new Error('upstream 101 response missing Connection: upgrade header');
  }
  if (requestKey) {
    if (!headers['sec-websocket-accept']) {
      throw new Error('upstream 101 response missing Sec-WebSocket-Accept header');
    }
    if (headers['sec-websocket-accept'] !== wsAccept(requestKey)) {
      throw new Error('upstream Sec-WebSocket-Accept mismatch');
    }
  }
}

/** 读取并校验上游 101 响应头；返回头部和已到达的后续帧字节。读取期间暂停 socket，避免丢数据。 */
export function readWebSocketUpgrade(
  socket: Duplex,
  requestKey?: string,
  timeoutMs = 30_000,
  maxHeaderBytes = MAX_HANDSHAKE_BYTES
): Promise<{ header: Buffer; rest: Buffer }> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      socket.off('data', onData);
      socket.off('error', onError);
      socket.off('close', onClose);
    };
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    const onData = (chunk: Buffer) => {
      if (settled) return;
      size += chunk.length;
      if (size > maxHeaderBytes) {
        socket.destroy();
        fail(new Error(`upstream WebSocket 101 response exceeds ${maxHeaderBytes} bytes`));
        return;
      }
      chunks.push(Buffer.from(chunk));
      const all = Buffer.concat(chunks);
      const end = all.indexOf('\r\n\r\n');
      if (end === -1) return;
      settled = true;
      cleanup();
      socket.pause();
      const header = Buffer.from(all.subarray(0, end + 4));
      const rest = Buffer.from(all.subarray(end + 4));
      try {
        validateWebSocketUpgrade(header.toString('latin1'), requestKey);
        resolve({ header, rest });
      } catch (err) {
        socket.destroy();
        reject(err as Error);
      }
    };
    const onError = (err: Error) => fail(err);
    const onClose = () => fail(new Error('upstream closed connection before WebSocket 101 response'));
    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timer = setTimeout(() => {
        socket.destroy();
        fail(new Error(`upstream WebSocket 101 timeout after ${timeoutMs}ms`));
      }, timeoutMs);
    }
    socket.on('data', onData);
    socket.on('error', onError);
    socket.on('close', onClose);
    socket.resume();
  });
}
