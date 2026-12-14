/**
 * 规则匹配器：按 host / path / 正则 / 通配符匹配请求 URL。
 * 优先级：exact > wildcard > regexp > path > all，同级按文件行号。
 * @module rules/matcher
 */

import type { ProxyRule, PatternType } from '../types';
import { wildcardToRegExp } from './parser';

const PRIORITY: Record<PatternType, number> = {
  exact: 5,
  wildcard: 4,
  regexp: 3,
  path: 2,
  all: 1
};

/** 判断 path 是否命中（支持尾部 * 通配） */
function pathMatches(pathname: string, pattern: string | undefined): boolean {
  if (!pattern || pattern === '/' || pattern === '*') return true;
  return wildcardToRegExp(pattern).test(pathname);
}

/** 判断 host 是否命中 */
function hostMatches(host: string, pattern: string | undefined): boolean {
  if (!pattern || pattern === '*') return true;
  if (pattern.startsWith('*.')) {
    const suffix = pattern.slice(1); // '.example.com'
    return host === pattern.slice(2) || host.endsWith(suffix);
  }
  if (pattern.includes('*')) return wildcardToRegExp(pattern).test(host);
  return host === pattern;
}

/** 单条规则是否匹配 URL */
export function matchRule(rule: ProxyRule, url: string): boolean {
  if (!rule.enabled) return false;
  if (rule.patternType === 'all') return true;
  if (rule.patternType === 'regexp') {
    // 重置 lastIndex，避免 g/y 标志导致连续请求结果不稳定
    if (rule.regex) rule.regex.lastIndex = 0;
    return rule.regex ? rule.regex.test(url) : false;
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  const host = parsed.hostname.toLowerCase();
  if (rule.patternType === 'path') return pathMatches(parsed.pathname, rule.pathPart);
  return hostMatches(host, rule.hostPart) && pathMatches(parsed.pathname, rule.pathPart);
}

/** 返回所有命中规则，按优先级排序（高优先级在前） */
export function matchRules(rules: ProxyRule[], url: string): ProxyRule[] {
  return rules
    .filter((rule) => matchRule(rule, url))
    .sort((a, b) => PRIORITY[b.patternType] - PRIORITY[a.patternType] || a.line - b.line);
}
