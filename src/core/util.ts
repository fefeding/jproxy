/** 通用工具函数 @module core/util */

import { randomUUID } from 'node:crypto';
import path from 'node:path';

/** 生成请求 ID */
export function requestId(): string {
  return randomUUID();
}

/**
 * 判断 authority（host 或 host:port）是否指向本机上的 jProxy 管理站点。
 * 控制台与代理共用端口，命中即表示请求在访问控制台自身（含 favicon 等资源）。
 */
export function isManagementAuthority(authority: string | undefined, managePort: number): boolean {
  if (!authority || !Number.isFinite(managePort) || managePort <= 0) return false;
  let host: string;
  let port: number;
  try {
    const url = new URL(`http://${authority.replace(/\/$/, '')}/`);
    host = url.hostname;
    port = url.port ? Number(url.port) : 80;
  } catch {
    return false;
  }
  if (port !== managePort) return false;
  const normalized = host.toLowerCase().replace(/^\[|\]$/g, '').replace(/^::ffff:/, '');
  return normalized === 'localhost' || normalized === '127.0.0.1' || normalized === '::1';
}

/**
 * 解析头信息文本。支持 JSON 对象与逐行 `Key: value` 两种写法，
 * 同时兼容 whistle 的 `key=value` 简写。
 */
export function parseHeaderText(input: string): Record<string, string> {
  const text = input.trim();
  if (!text) return {};
  if (text.startsWith('{')) {
    try {
      const parsed = JSON.parse(text) as Record<string, unknown>;
      const out: Record<string, string> = {};
      for (const [key, value] of Object.entries(parsed)) {
        out[key.toLowerCase()] = String(value);
      }
      return out;
    } catch {
      // 退回到逐行解析
    }
  }
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const match = /^([^:=]+?)\s*[:=]\s*(.*)$/.exec(trimmed);
    if (match) out[match[1].toLowerCase()] = match[2];
  }
  return out;
}

/** 归一化为小写 header 名 */
export function lowerHeaders(headers: Record<string, string | string[] | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    out[key.toLowerCase()] = Array.isArray(value) ? value.join(', ') : String(value);
  }
  return out;
}

/** 把 header 对象转成可写回 Node 请求的形式 */
export function toHeaderMap(headers: Record<string, string>): Record<string, string> {
  return { ...headers };
}

/** 解析 {name} 引用；未找到时保留原文，便于排查拼写错误 */
export function resolveValue(input: string, values: Record<string, string>): string {
  // 只替换 {name} 形式（name 为标识符）；JSON 对象 {"k":"v"} 里的花括号不会被误当作引用
  return input.replace(/\{([\w.-]+)\}/g, (full, name: string) => {
    const value = values[name.trim()];
    return value === undefined ? full : value;
  });
}

/** 由路径推断 MIME */
export function mimeOf(file: string): string {
  const ext = path.extname(file).toLowerCase();
  const map: Record<string, string> = {
    '.html': 'text/html; charset=utf-8',
    '.htm': 'text/html; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.txt': 'text/plain; charset=utf-8',
    '.xml': 'application/xml; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.ico': 'image/x-icon',
    '.woff2': 'font/woff2',
    '.map': 'application/json; charset=utf-8'
  };
  return map[ext] || 'application/octet-stream';
}

/** 解析 host:port，缺省端口按协议补全 */
export function normalizeProxyAddress(input: string, defaultPort = 80): { host: string; port: number } {
  const text = input.replace(/^(https?|socks5?):\/\//i, '').replace(/\/$/, '');
  const idx = text.lastIndexOf(':');
  if (idx === -1 || idx < text.indexOf(']')) return { host: text, port: defaultPort };
  const host = text.slice(0, idx);
  const port = Number(text.slice(idx + 1));
  return { host, port: Number.isFinite(port) ? port : defaultPort };
}

/** 安全的 JSON 解析，失败返回默认值 */
export function safeJson<T>(input: string | undefined, fallback: T): T {
  if (!input) return fallback;
  try {
    return JSON.parse(input) as T;
  } catch {
    return fallback;
  }
}

/** 字符串转 Buffer（兼容历史调用里的 undefined） */
export function toBuffer(input: string | Buffer | null | undefined): Buffer {
  if (Buffer.isBuffer(input)) return input;
  if (input === null || input === undefined) return Buffer.alloc(0);
  return Buffer.from(input, 'utf8');
}
