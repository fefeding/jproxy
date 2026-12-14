/**
 * whistle 风格规则文本解析：一行 = 匹配模式 + 若干 `operator://value`。
 * 支持 `#` 注释、`!` 禁用行、`@group` 分组，以及 ```name ... ``` 值块。
 * @module rules/parser
 */

import type { ProxyRule, RuleOperatorEntry, RuleSet } from '../types';
import { OPERATOR_SUFFIX } from '../core/constants';

/** 把通配符字符串转成正则（* 匹配任意字符） */
export function wildcardToRegExp(input: string, anchored = true): RegExp {
  const escaped = input.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`${anchored ? '^' : ''}${escaped}${anchored ? '$' : ''}`);
}

/** 解析一行里的所有 operator://value，value 截止到下一个 operator 开头 */
export function parseOperators(rest: string): RuleOperatorEntry[] {
  const out: RuleOperatorEntry[] = [];
  const operatorRe = /(?:^|\s)([A-Za-z][\w-]*):\/\//g;
  const matches = Array.from(rest.matchAll(operatorRe));
  for (let i = 0; i < matches.length; i++) {
    const match = matches[i];
    const name = match[1];
    const valueStart = (match.index ?? 0) + match[0].length;
    const valueEnd = i + 1 < matches.length ? (matches[i + 1].index ?? rest.length) : rest.length;
    const value = rest.slice(valueStart, valueEnd).trim();
    out.push({ name, value, raw: `${name}${OPERATOR_SUFFIX}${value}` });
  }
  return out;
}

/** 判断并编译正则模式 /pattern/flags */
function compileRegexp(pattern: string): RegExp | undefined {
  const match = /^\/(.*)\/([gimsuy]*)$/.exec(pattern);
  if (!match) return undefined;
  try {
    return new RegExp(match[1], match[2]);
  } catch {
    return undefined;
  }
}

/** 编译单条规则的匹配模式 */
export function compilePattern(pattern: string): Pick<ProxyRule, 'patternType' | 'regex' | 'hostPart' | 'pathPart'> {
  const regex = compileRegexp(pattern);
  if (regex) return { patternType: 'regexp', regex };
  if (pattern === '*') return { patternType: 'all' };

  const slashIdx = pattern.indexOf('/');
  if (slashIdx === 0) {
    // 仅路径的模式，例如 /api/*
    return { patternType: 'path', pathPart: pattern };
  }
  const hostPart = slashIdx === -1 ? pattern : pattern.slice(0, slashIdx);
  const pathPart = slashIdx === -1 ? undefined : pattern.slice(slashIdx);
  const patternType = hostPart.includes('*') ? 'wildcard' : 'exact';
  return { patternType, hostPart, pathPart };
}

/**
 * 解析规则文件。值块语法：
 * ```mockName
 * hello
 * world
 * ```
 */
export function parseRules(raw: string, source = 'default'): RuleSet {
  const lines = raw.split(/\r?\n/);
  const rules: ProxyRule[] = [];
  const values: Record<string, string> = {};
  let group: string | undefined;
  let valueName: string | null = null;
  let valueLines: string[] = [];
  let counter = 0;

  const flushValue = () => {
    if (valueName !== null) values[valueName] = valueLines.join('\n');
    valueName = null;
    valueLines = [];
  };

  for (let i = 0; i < lines.length; i++) {
    const original = lines[i];
    const line = original.trim();

    if (valueName !== null) {
      if (line === '```') {
        flushValue();
      } else {
        valueLines.push(original);
      }
      continue;
    }
    const valueOpen = /^```\s*([\w.-]+)\s*$/.exec(line);
    if (valueOpen) {
      valueName = valueOpen[1];
      valueLines = [];
      continue;
    }
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('@')) {
      group = line.slice(1).trim() || undefined;
      continue;
    }

    let enabled = true;
    let body = line;
    if (body.startsWith('!')) {
      enabled = false;
      body = body.slice(1).trim();
    }
    if (!body) continue;

    // 第一个空白之前的片段是匹配模式；其余是操作符
    const split = body.search(/\s/);
    const pattern = split === -1 ? body : body.slice(0, split);
    const rest = split === -1 ? '' : body.slice(split).trim();
    const operators = parseOperators(rest);
    const compiled = compilePattern(pattern);

    rules.push({
      id: `${source}-${++counter}`,
      line: i + 1,
      raw: body,
      pattern,
      ...compiled,
      operators,
      enabled,
      group,
      source
    });
  }
  flushValue();

  return { rules, values, raw };
}

/** 序列化规则集（把值块写回文件） */
export function serializeRules(ruleSet: RuleSet): string {
  const chunks: string[] = [];
  let lastGroup: string | undefined;
  for (const rule of ruleSet.rules) {
    if (rule.group && rule.group !== lastGroup) {
      chunks.push(`@${rule.group}`);
      lastGroup = rule.group;
    }
    chunks.push(`${rule.enabled ? '' : '!'}${rule.raw}`);
  }
  for (const [name, value] of Object.entries(ruleSet.values)) {
    chunks.push(`\n\`\`\`${name}\n${value}\n\`\`\``);
  }
  return `${chunks.join('\n')}\n`;
}
