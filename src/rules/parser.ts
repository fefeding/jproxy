/**
 * whistle 风格规则文本解析：一行 = 匹配模式 + 若干 `operator://value`。
 * 支持 `#` 注释、`!` 禁用行、`@group` 分组，以及 ```name ... ``` 值块。
 * @module rules/parser
 */

import type { ProxyRule, RuleOperatorEntry, RuleSet } from '../types';
import { BUILTIN_OPERATORS, OPERATOR_SUFFIX } from '../core/constants';

/** 裸地址目标在规则内部归一化为此操作符 */
export const TARGET_OPERATOR = 'target';

/**
 * 可选的规则 id 标记，写在规则行上一行。删除规则时保留其他规则的标记即可保持 id 稳定，
 * 未标记的规则仍沿用 `${source}-序号` 的兼容形式。
 */
export const RULE_ID_MARKER = /^\s*#\s*@jproxy-id:\s*(\S+)\s*$/;

/** 把通配符字符串转成正则（* 匹配任意字符） */
export function wildcardToRegExp(input: string, anchored = true): RegExp {
  const escaped = input.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`${anchored ? '^' : ''}${escaped}${anchored ? '$' : ''}`);
}

/** 第一个 token 是否可当作上游目标：host:port、http(s)://... 等 */
function isTargetToken(token: string, known: ReadonlySet<string>): boolean {
  const scheme = /^([A-Za-z][\w+.-]*):\/\//.exec(token)?.[1]?.toLowerCase();
  if (scheme) {
    // 已注册操作符（含插件自定义）优先按操作符解析
    if (known.has(scheme)) return false;
    return /^(?:https?|wss?|http2|tcp|tls)$/.test(scheme);
  }
  if (/^\[[^\]]+\]:\d+(?:\/\S*)?$/.test(token)) return true;
  if (/^[\w.-]+:\d+(?:\/\S*)?$/.test(token)) return true;
  return /^(?:localhost|[\w-]+(?:\.[\w-]+)+)(?:\/\S*)?$/i.test(token);
}

export interface RuleTail {
  operators: RuleOperatorEntry[];
  /** 未被识别的片段（含未注册的 name://），供校验器提示 */
  unrecognized: Array<{ text: string; index: number }>;
}

/**
 * 解析一行里的所有 operator://value，value 截止到下一个已知 operator 开头。
 * 额外的宽松语法：第一个 token 若是裸地址或 http(s) URL，直接视作 target 操作符。
 * `known` 传入已注册的操作符名集合时，值内部的 `xxx://`（如 redirect 的目标 URL）
 * 只有 name 在集合中才会被视为下一个操作符，否则保留在值里。
 */
export function parseRuleTail(rest: string, known?: ReadonlySet<string>): RuleTail {
  const knownNames = new Set<string>([...BUILTIN_OPERATORS, ...(known || [])]);
  const operators: RuleOperatorEntry[] = [];
  const unrecognized: Array<{ text: string; index: number }> = [];

  let cursor = 0;
  const firstToken = /^(\s*)(\S+)/.exec(rest);
  if (firstToken && isTargetToken(firstToken[2], knownNames)) {
    const target = firstToken[2];
    operators.push({ name: TARGET_OPERATOR, value: target, raw: `${TARGET_OPERATOR}${OPERATOR_SUFFIX}${target}` });
    cursor = firstToken[1].length + target.length;
  }

  const body = rest.slice(cursor);
  const matches = Array.from(body.matchAll(/(?:^|\s)([A-Za-z][\w-]*):\/\//g));
  let pos = 0;
  let i = 0;
  while (i < matches.length) {
    const match = matches[i];
    const matchStart = match.index ?? 0;
    const leading = body.slice(pos, matchStart).trim();
    if (leading) unrecognized.push({ text: leading, index: cursor + pos });

    let end = body.length;
    for (let j = i + 1; j < matches.length; j++) {
      if (knownNames.has(matches[j][1])) {
        end = matches[j].index ?? body.length;
        break;
      }
    }
    // 与旧行为一致：第一个操作符总是接受（插件可能在 setRules 之后才注册）
    if (knownNames.has(match[1]) || i === 0) {
      const tokenStart = matchStart + (/^\s/.test(match[0]) ? 1 : 0);
      const valueStart = tokenStart + match[1].length + OPERATOR_SUFFIX.length;
      const value = body.slice(valueStart, end).trim();
      operators.push({ name: match[1], value, raw: `${match[1]}${OPERATOR_SUFFIX}${value}` });
    } else {
      const text = body.slice(matchStart, end).trim();
      if (text) unrecognized.push({ text, index: cursor + matchStart });
    }
    pos = end;
    i++;
    while (i < matches.length && (matches[i].index ?? 0) < end) i++;
  }
  const tail = body.slice(pos).trim();
  if (tail) unrecognized.push({ text: tail, index: cursor + pos });

  return { operators, unrecognized };
}

/** 解析一行里的所有操作符（裸地址已归一化为 target） */
export function parseOperators(rest: string, known?: ReadonlySet<string>): RuleOperatorEntry[] {
  return parseRuleTail(rest, known).operators;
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
export function parseRules(raw: string, source = 'default', known?: ReadonlySet<string>): RuleSet {
  const lines = raw.split(/\r?\n/);
  const rules: ProxyRule[] = [];
  const values: Record<string, string> = {};
  let group: string | undefined;
  let valueName: string | null = null;
  let valueLines: string[] = [];
  let counter = 0;
  let pendingId: string | undefined;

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
    const marker = RULE_ID_MARKER.exec(line);
    if (marker) {
      pendingId = marker[1];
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
    const operators = parseOperators(rest, known);
    const compiled = compilePattern(pattern);

    const fallbackId = `${source}-${++counter}`;
    const id = pendingId || fallbackId;
    pendingId = undefined;
    // 显式标记的数字部分也要计入序号，避免后续未标记规则拿到重复 id
    const markedNumber = /-(\d+)$/.exec(id);
    if (markedNumber) counter = Math.max(counter, Number(markedNumber[1]));

    rules.push({
      id,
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
