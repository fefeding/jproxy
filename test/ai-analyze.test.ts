import { describe, expect, it } from 'vitest';
import { analyzeCaptures, escapeMarkdownCell, formatAnalysisMarkdown, type CaptureLike } from '../src/ai/analyze';

const items: CaptureLike[] = [
  {
    id: '1', startedAt: 1000, method: 'POST', url: 'https://a.com/api?token=secret', host: 'a.com',
    path: '/api', isHttps: true, statusCode: 200, httpVersion: '2.0', timing: { duration: 300 },
    matchedRules: ['a.com  resHeaders://{"x":"1"}'], reqBodySize: 100, resBodySize: 500, mimeType: 'application/json'
  },
  {
    id: '2', startedAt: 1500, method: 'GET', url: 'https://a.com/api?token=secret', host: 'a.com',
    path: '/api', isHttps: true, statusCode: 200, httpVersion: '2.0', timing: { duration: 100 },
    matchedRules: [], reqBodySize: 0, resBodySize: 400, mimeType: 'application/json'
  },
  {
    id: '3', startedAt: 1800, method: 'GET', url: 'http://b.com/static/a.png', host: 'b.com',
    path: '/static/a.png', isHttps: false, statusCode: 404, httpVersion: '1.1', timing: { duration: 50 },
    error: 'not found', reqBodySize: 0, resBodySize: 1000, mimeType: 'image/png'
  }
];

describe('capture analysis', () => {
  it('aggregates hosts, statuses, duplicates, slowest, largest, errors and rules', () => {
    const result = analyzeCaptures(items, { topN: 2 });
    expect(result.total).toBe(3);
    expect(result.timeRange.durationMs).toBe(800);
    expect(result.totals).toEqual({ reqBytes: 100, resBytes: 1900 });
    expect(result.byHost.map((h) => h.host)).toEqual(['a.com', 'b.com']);
    expect(result.byHost[0]).toMatchObject({ count: 2, httpCount: 0, httpsCount: 2 });
    expect(result.byStatus).toEqual({ '200': 2, '404': 1 });
    expect(result.byHttpVersion).toEqual({ '2.0': 2, '1.1': 1 });
    expect(result.duplicates).toHaveLength(1);
    expect(result.duplicates[0].url).not.toContain('secret');
    expect(result.slowest[0].duration).toBe(300);
    expect(result.largest[0].resBodySize).toBe(1000);
    expect(result.errors).toHaveLength(1);
    expect(result.ruleMatches).toEqual([{ rule: 'a.com  resHeaders://{"x":"1"}', count: 1 }]);
    expect(result.security.insecureHttpCount).toBe(1);
    expect(result.security.sensitiveQueryParams).toContain('token');
    expect(result.insights.join('\n')).toContain('明文 HTTP');
  });

  it('supports disabling redaction and empty capture sets', () => {
    const result = analyzeCaptures(items, { redact: false });
    expect(result.duplicates[0].url).toContain('token=secret');
    const empty = analyzeCaptures([]);
    expect(empty.total).toBe(0);
    expect(empty.insights[0]).toContain('没有抓包记录');
    expect(formatAnalysisMarkdown(empty)).toContain('没有抓包记录');
  });

  it('renders a readable Markdown report', () => {
    const md = formatAnalysisMarkdown(analyzeCaptures(items));
    expect(md).toContain('# jProxy 抓包分析');
    expect(md).toContain('## 按域名');
    expect(md).toContain('## 重复请求');
    expect(md).toContain('## 最慢请求');
    expect(md).toContain('## 错误请求');
    expect(md).not.toContain('secret');
  });
});

describe('analysis regression fixes', () => {
  it('does not claim redaction when redact is disabled', () => {
    const result = analyzeCaptures(items, { redact: false });
    expect(result.insights.join('\n')).toContain('当前未脱敏');
    expect(result.insights.join('\n')).not.toContain('报告中已脱敏');
  });

  it('reports network errors that have no 4xx/5xx status code', () => {
    const result = analyzeCaptures([{
      id: 'net', method: 'GET', url: 'https://a.com/', host: 'a.com', statusCode: 0, error: 'ECONNREFUSED'
    }]);
    const insights = result.insights.join('\n');
    expect(insights).toContain('网络错误×1');
    expect(insights).not.toContain('无 HTTP 错误');
    expect(result.security.failedCount).toBe(1);
  });

  it('caps error rows with topN', () => {
    const many = Array.from({ length: 8 }, (_, i) => ({
      id: String(i), method: 'GET', url: `https://a.com/${i}`, host: 'a.com', statusCode: 500
    }));
    expect(analyzeCaptures(many, { topN: 3 }).errors).toHaveLength(3);
  });

  it('escapes Markdown table cells', () => {
    expect(escapeMarkdownCell('a|b')).toBe('a\\|b');
    const md = formatAnalysisMarkdown(analyzeCaptures([{
      id: '1', method: 'GET|POST', url: 'https://a.com/', host: 'a|b.com', statusCode: 200
    }]));
    expect(md).toContain('a\\|b.com');
    expect(md).toContain('GET\\|POST');
  });
});
