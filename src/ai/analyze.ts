/**
 * 抓包聚合分析：把 /api/captures 的摘要转换为 AI 可直接消费的结构化报告与 Markdown。
 * @module ai/analyze
 */

import { SENSITIVE_QUERY_KEYS, redactUrl } from './redact';

export interface CaptureLike {
  id?: string;
  startedAt?: number;
  method?: string;
  url?: string;
  host?: string;
  path?: string;
  isHttps?: boolean;
  statusCode?: number;
  error?: string;
  httpVersion?: string;
  timing?: { duration?: number };
  matchedRules?: string[];
  reqBodySize?: number;
  resBodySize?: number;
  mimeType?: string;
}

export interface AnalyzeOptions {
  /** 排行列表展示条数，默认 10 */
  topN?: number;
  /** 是否对输出 URL 脱敏，默认 true */
  redact?: boolean;
}

export interface HostStat {
  host: string;
  count: number;
  reqBytes: number;
  resBytes: number;
  methods: string[];
  statuses: string[];
  httpCount: number;
  httpsCount: number;
}

export interface DuplicateStat {
  url: string;
  count: number;
}

export interface TopCapture {
  id: string;
  method: string;
  url: string;
  statusCode: number;
  duration: number;
  resBodySize: number;
  mimeType: string;
}

export interface RuleMatchStat {
  rule: string;
  count: number;
}

export interface CaptureAnalysis {
  total: number;
  timeRange: { start?: number; end?: number; durationMs: number };
  totals: { reqBytes: number; resBytes: number };
  byHost: HostStat[];
  byStatus: Record<string, number>;
  byMethod: Record<string, number>;
  byHttpVersion: Record<string, number>;
  byMimeType: Record<string, number>;
  duplicates: DuplicateStat[];
  slowest: TopCapture[];
  largest: TopCapture[];
  errors: TopCapture[];
  ruleMatches: RuleMatchStat[];
  security: {
    insecureHttpCount: number;
    sensitiveQueryParams: string[];
    failedCount: number;
  };
  insights: string[];
}

function safeUrl(url: string, redact: boolean): string {
  return redact ? redactUrl(url) : url;
}

/** 转义 Markdown 表格单元格中的管道符，避免异常 Host / 规则文本破坏表格 */
export function escapeMarkdownCell(value: unknown): string {
  return String(value ?? '').replace(/\|/g, '\\|');
}

function countBy<T>(items: T[], key: (item: T) => string | undefined): Record<string, number> {
  const result: Record<string, number> = {};
  for (const item of items) {
    const name = key(item) || 'unknown';
    result[name] = (result[name] || 0) + 1;
  }
  return result;
}

function toTop(item: CaptureLike, redact: boolean): TopCapture {
  return {
    id: item.id || '',
    method: item.method || 'GET',
    url: safeUrl(item.url || '', redact),
    statusCode: item.statusCode || 0,
    duration: item.timing?.duration || 0,
    resBodySize: item.resBodySize || 0,
    mimeType: item.mimeType || ''
  };
}

/** 对抓包摘要做多维聚合，并给出便于 AI 推理的自动洞察 */
export function analyzeCaptures(items: CaptureLike[], options: AnalyzeOptions = {}): CaptureAnalysis {
  const topN = options.topN ?? 10;
  const redact = options.redact !== false;
  const starts = items.map((item) => item.startedAt).filter((v): v is number => typeof v === 'number');
  const start = starts.length ? Math.min(...starts) : undefined;
  const end = starts.length ? Math.max(...starts) : undefined;
  const durations = items.map((item) => item.timing?.duration || 0);

  const hostMap = new Map<string, HostStat>();
  const urlMap = new Map<string, number>();
  const ruleMap = new Map<string, number>();
  const sensitiveParams = new Set<string>();
  let reqBytes = 0;
  let resBytes = 0;
  let insecureHttpCount = 0;

  for (const item of items) {
    reqBytes += item.reqBodySize || 0;
    resBytes += item.resBodySize || 0;
    if (item.isHttps === false) insecureHttpCount += 1;
    const host = item.host || 'unknown';
    let stat = hostMap.get(host);
    if (!stat) {
      stat = { host, count: 0, reqBytes: 0, resBytes: 0, methods: [], statuses: [], httpCount: 0, httpsCount: 0 };
      hostMap.set(host, stat);
    }
    stat.count += 1;
    stat.reqBytes += item.reqBodySize || 0;
    stat.resBytes += item.resBodySize || 0;
    if (!stat.methods.includes(item.method || 'GET')) stat.methods.push(item.method || 'GET');
    const status = String(item.statusCode || 0);
    if (!stat.statuses.includes(status)) stat.statuses.push(status);
    if (item.isHttps === false) stat.httpCount += 1;
    else stat.httpsCount += 1;

    if (item.url) {
      urlMap.set(item.url, (urlMap.get(item.url) || 0) + 1);
      try {
        for (const key of new URL(item.url).searchParams.keys()) {
          if (SENSITIVE_QUERY_KEYS.has(key.toLowerCase().replace(/[-.\s]/g, '_'))) sensitiveParams.add(key);
        }
      } catch {
        /* 忽略非法 URL */
      }
    }
    for (const rule of item.matchedRules || []) {
      ruleMap.set(rule, (ruleMap.get(rule) || 0) + 1);
    }
  }

  const byHost = Array.from(hostMap.values()).sort((a, b) => b.count - a.count || b.resBytes - a.resBytes);
  const duplicates = Array.from(urlMap.entries())
    .filter(([, count]) => count > 1)
    .map(([url, count]) => ({ url: safeUrl(url, redact), count }))
    .sort((a, b) => b.count - a.count || a.url.localeCompare(b.url));

  const byStatus = countBy(items, (item) => (item.statusCode ? String(item.statusCode) : 'unknown'));
  const byMethod = countBy(items, (item) => item.method);
  const byHttpVersion = countBy(items, (item) => item.httpVersion);
  const byMimeType = countBy(items, (item) => (item.mimeType || '').split(';')[0] || 'unknown');
  const errors = items
    .filter((item) => (item.statusCode || 0) >= 400 || !!item.error)
    .slice(0, topN)
    .map((item) => toTop(item, redact));
  const slowest = items
    .slice()
    .sort((a, b) => (b.timing?.duration || 0) - (a.timing?.duration || 0))
    .slice(0, topN)
    .map((item) => toTop(item, redact));
  const largest = items
    .slice()
    .sort((a, b) => (b.resBodySize || 0) - (a.resBodySize || 0))
    .slice(0, topN)
    .map((item) => toTop(item, redact));

  const insights: string[] = [];
  if (!items.length) {
    insights.push('当前没有抓包记录；确认代理已启动且系统/浏览器代理指向 jProxy 端口。');
  } else {
    insights.push(`${items.length} 条请求，${start !== undefined && end !== undefined ? `时间跨度 ${end - start} ms` : '时间未知'}，总响应 ${resBytes} B。`);
    const httpErrors = Object.entries(byStatus).filter(([code]) => /^[45]\d\d$/.test(code));
    const networkErrors = items.filter((item) => !!item.error && !/^[45]\d\d$/.test(String(item.statusCode || ''))).length;
    const failedTotal = httpErrors.reduce((sum, [, n]) => sum + n, 0) + networkErrors;
    const failedDetail = [
      ...httpErrors.map(([code, n]) => `${code}×${n}`),
      ...(networkErrors ? [`网络错误×${networkErrors}`] : [])
    ];
    insights.push(failedTotal ? `存在失败请求：${failedDetail.join(', ')}。` : '全部请求均返回 2xx/3xx，无 HTTP 错误。');
    if (duplicates.length) insights.push(`${duplicates.length} 个 URL 重复出现，可能是多次加载、重试或缓存未命中。`);
    if (ruleMap.size) insights.push(`命中 ${ruleMap.size} 条规则（共 ${Array.from(ruleMap.values()).reduce((a, b) => a + b, 0)} 次）。`);
    else insights.push('无规则命中：当前规则与这批流量不匹配，或规则被禁用。');
    if (insecureHttpCount) insights.push(`${insecureHttpCount} 条明文 HTTP 请求，存在被窃听/篡改风险。`);
    if (sensitiveParams.size) insights.push(`URL 中含敏感参数名：${Array.from(sensitiveParams).join(', ')}（${redact ? '报告中已脱敏' : '当前未脱敏'}）。`);
    if (durations.length) {
      const avg = Math.round(durations.reduce((a, b) => a + b, 0) / durations.length);
      insights.push(`耗时范围 ${Math.min(...durations)}–${Math.max(...durations)} ms，均值 ${avg} ms。`);
    }
  }

  return {
    total: items.length,
    timeRange: { start, end, durationMs: start !== undefined && end !== undefined ? end - start : 0 },
    totals: { reqBytes, resBytes },
    byHost,
    byStatus,
    byMethod,
    byHttpVersion,
    byMimeType,
    duplicates,
    slowest,
    largest,
    errors,
    ruleMatches: Array.from(ruleMap.entries()).map(([rule, count]) => ({ rule, count })),
    security: {
      insecureHttpCount,
      sensitiveQueryParams: Array.from(sensitiveParams),
      failedCount: errors.length
    },
    insights
  };
}

function formatTopTable(rows: TopCapture[], title: string): string[] {
  if (!rows.length) return [];
  const lines = [`### ${title}`, '', '| 方法 | 状态码 | 耗时(ms) | 响应(B) | URL |', '| --- | ---: | ---: | ---: | --- |'];
  for (const row of rows) {
    lines.push(`| ${escapeMarkdownCell(row.method)} | ${escapeMarkdownCell(row.statusCode)} | ${escapeMarkdownCell(row.duration)} | ${escapeMarkdownCell(row.resBodySize)} | \`${escapeMarkdownCell(row.url)}\` |`);
  }
  return lines;
}

/** 将分析结果渲染为适合直接贴进 AI 对话的 Markdown 报告 */
export function formatAnalysisMarkdown(analysis: CaptureAnalysis): string {
  const lines: string[] = ['# jProxy 抓包分析', ''];
  lines.push('## 概览', '');
  for (const insight of analysis.insights) lines.push(`- ${insight}`);
  if (!analysis.total) return lines.join('\n');

  lines.push('', '## 按域名', '', '| 域名 | 条数 | 响应(B) | 方法 | 状态码 | HTTP/HTTPS |', '| --- | ---: | ---: | --- | --- | --- |');
  for (const host of analysis.byHost) {
    lines.push(`| ${escapeMarkdownCell(host.host)} | ${escapeMarkdownCell(host.count)} | ${escapeMarkdownCell(host.resBytes)} | ${escapeMarkdownCell(host.methods.join('/'))} | ${escapeMarkdownCell(host.statuses.join('/'))} | ${host.httpCount}/${host.httpsCount} |`);
  }

  lines.push('', '## 分布', '');
  lines.push(`- 状态码：${Object.entries(analysis.byStatus).map(([k, v]) => `${k}×${v}`).join(', ')}`);
  lines.push(`- 方法：${Object.entries(analysis.byMethod).map(([k, v]) => `${k}×${v}`).join(', ')}`);
  lines.push(`- HTTP 版本：${Object.entries(analysis.byHttpVersion).map(([k, v]) => `${k}×${v}`).join(', ')}`);
  if (analysis.ruleMatches.length) {
    lines.push(`- 规则命中：${analysis.ruleMatches.map((r) => `${r.rule}×${r.count}`).join('; ')}`);
  }

  if (analysis.duplicates.length) {
    lines.push('', '## 重复请求', '');
    for (const dup of analysis.duplicates.slice(0, 20)) lines.push(`- ${dup.count}× \`${dup.url}\``);
  }
  lines.push('', ...formatTopTable(analysis.slowest, '最慢请求'));
  lines.push('', ...formatTopTable(analysis.largest, '最大响应'));
  lines.push('', ...formatTopTable(analysis.errors, '错误请求'));
  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd() + '\n';
}
