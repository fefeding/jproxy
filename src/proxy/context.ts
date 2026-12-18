/** 请求上下文构造工具 @module proxy/context */

import net from 'node:net';
import type { RequestContext } from '../types';
import { lowerHeaders, requestId } from '../core/util';

export interface ContextInit {
  method: string;
  url: string;
  httpVersion?: string;
  reqHeaders: Record<string, string | string[] | undefined>;
  isHttps?: boolean;
  remoteIp?: string;
  clientPort?: number;
  isWebSocket?: boolean;
}

export function createRequestContext(init: ContextInit): RequestContext {
  let path = '/';
  let host = '';
  let targetIp: string | undefined;
  let targetPort: number | undefined;
  try {
    const url = new URL(init.url);
    path = `${url.pathname}${url.search}`;
    host = url.host;
    if (net.isIP(url.hostname)) targetIp = url.hostname;
    targetPort = Number(url.port) || (url.protocol === 'https:' || url.protocol === 'wss:' ? 443 : 80);
  } catch {
    host = String(init.reqHeaders.host || '');
  }
  return {
    id: requestId(),
    startedAt: Date.now(),
    method: init.method.toUpperCase(),
    url: init.url,
    path,
    host,
    isHttps: !!init.isHttps,
    httpVersion: init.httpVersion || '1.1',
    reqHeaders: lowerHeaders(init.reqHeaders),
    resHeaders: {},
    reqBody: null,
    resBody: null,
    statusCode: 200,
    matchedRules: [],
    timing: {},
    meta: {},
    isWebSocket: init.isWebSocket,
    remoteIp: init.remoteIp,
    clientPort: init.clientPort,
    targetIp,
    targetPort
  };
}

export function finishContext(ctx: RequestContext): void {
  ctx.endedAt = Date.now();
  ctx.timing.duration = ctx.endedAt - ctx.startedAt;
}
