/**
 * 规则校验器：逐行检查语法与语义问题，供编辑器实时提示与保存前拦截。
 * 纯函数，不依赖 RuleEngine 实例。
 * @module rules/validate
 */

import type { ProxyRule } from '../types';
import { BUILTIN_OPERATORS } from '../core/constants';
import { compilePattern, parseRuleTail, parseRules } from './parser';
import { matchRule } from './matcher';

export type IssueSeverity = 'error' | 'warning' | 'info';

export interface RuleIssue {
  /** 1-based 行号 */
  line: number;
  column: number;
  severity: IssueSeverity;
  message: string;
  /** 英文消息，供 UI 切换语言时显示 */
  messageEn: string;
}

export interface RuleValidation {
  ok: boolean;
  issues: RuleIssue[];
  /** 解析出的规则数量（不含禁用行） */
  ruleCount: number;
  /** 解析出的值块名称 */
  valueNames: string[];
}

/** 从值文本中提取 {name} 引用（排除 {{ }} 转义；引用名仅限标识符，JSON 对象 {"k":"v"} 不算引用） */
export function extractValueRefs(text: string): string[] {
  const refs: string[] = [];
  const re = /(?<!\{)\{([\w.-]+)\}(?!\})/g;
  for (const match of text.matchAll(re)) refs.push(match[1].trim());
  return refs;
}

/**
 * 校验规则文本。检查项：
 * - 行尾是否缺少匹配模式或操作符
 * - 操作符名是否已注册（内置或 extraOperators）
 * - 正则模式 /.../flags 是否合法
 * - 通配模式是否含非法字符
 * - {name} 引用是否有对应的值块或外部 values 键值
 * - 值块是否未闭合 / 重复定义
 */
export function validateRules(raw: string, extraOperators: string[] = [], extraValues: string[] = []): RuleValidation {
  const issues: RuleIssue[] = [];
  const known = new Set<string>([...BUILTIN_OPERATORS, ...extraOperators]);
  const lines = raw.split(/\r?\n/);

  const set = parseRules(raw, 'default', known);
  const valueNames = Array.from(new Set([...Object.keys(set.values), ...extraValues]));
  const valueNameSet = new Set(valueNames);
  const valueDefined = new Map<string, number>();

  let inValueBlock = false;
  let valueBlockStart = 0;
  let valueBlockName = '';

  const closeValueBlock = (lineNo: number) => {
    inValueBlock = false;
    if (valueDefined.has(valueBlockName)) {
      issues.push({
        line: valueBlockStart,
        column: 1,
        severity: 'warning',
        message: `值块 \`${valueBlockName}\` 重复定义（首次在第 ${valueDefined.get(valueBlockName)} 行）`,
        messageEn: `Value block \`${valueBlockName}\` is defined more than once (first at line ${valueDefined.get(valueBlockName)})`
      });
    } else {
      valueDefined.set(valueBlockName, valueBlockStart);
    }
  };

  for (let i = 0; i < lines.length; i++) {
    const lineNo = i + 1;
    const original = lines[i];
    const trimmed = original.trim();

    if (inValueBlock) {
      if (trimmed === '```') closeValueBlock(lineNo);
      continue;
    }

    const valueOpen = /^```\s*([\w.-]+)\s*$/.exec(trimmed);
    if (valueOpen) {
      inValueBlock = true;
      valueBlockStart = lineNo;
      valueBlockName = valueOpen[1];
      continue;
    }
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (trimmed.startsWith('@')) continue;

    let body = trimmed;
    if (body.startsWith('!')) body = body.slice(1).trim();
    const colOffset = Math.max(0, original.indexOf(body));

    const split = body.search(/\s/);
    const pattern = split === -1 ? body : body.slice(0, split);
    const rest = split === -1 ? '' : body.slice(split).trim();
    const patternColumn = colOffset + 1;

    if (pattern.startsWith('/')) {
      const regex = /^\/(.*)\/([gimsuy]*)$/.exec(pattern);
      if (!regex) {
        issues.push({
          line: lineNo,
          column: patternColumn,
          severity: 'error',
          message: '正则模式缺少结束的 `/`，正确写法如 `/pattern/i`',
          messageEn: 'Regexp pattern is missing the closing `/`, e.g. `/pattern/i`'
        });
      } else {
        try {
          new RegExp(regex[1], regex[2]);
        } catch (err) {
          issues.push({
            line: lineNo,
            column: patternColumn,
            severity: 'error',
            message: `正则无效：${(err as Error).message}`,
            messageEn: `Invalid regexp: ${(err as Error).message}`
          });
        }
      }
    } else if (pattern !== '*' && /[{}]/.test(pattern)) {
      issues.push({
        line: lineNo,
        column: patternColumn,
        severity: 'error',
        message: '匹配模式不能包含 `{}`；值引用只能用在操作符值中',
        messageEn: 'Match patterns cannot contain `{}`; value references belong in operator values'
      });
    }

    if (!rest) {
      if (!trimmed.startsWith('!')) {
        issues.push({
          line: lineNo,
          column: patternColumn + pattern.length,
          severity: 'warning',
          message: '该行只有匹配模式，没有操作符，不会产生任何效果',
          messageEn: 'This line has a pattern but no operator, so it has no effect'
        });
      }
      continue;
    }

    const tail = parseRuleTail(rest, known);
    const operators = tail.operators;
    const restColumn = colOffset + body.indexOf(rest) + 1;

    for (const fragment of tail.unrecognized) {
      const column = restColumn + fragment.index + 1;
      const unknownOperators = Array.from(fragment.text.matchAll(/(?:^|\s)([A-Za-z][\w-]*):\/\//g));
      if (unknownOperators.length) {
        for (const match of unknownOperators) {
          issues.push({
            line: lineNo,
            column,
            severity: 'error',
            message: `未知操作符「${match[1]}」，可参考右侧操作符速查`,
            messageEn: `Unknown operator "${match[1]}"; see the operator reference on the right`
          });
        }
      } else {
        issues.push({
          line: lineNo,
          column,
          severity: 'error',
          message: `无法识别的片段「${fragment.text}」，操作符必须写成 name://value，目标地址可直接写 host:port`,
          messageEn: `Unrecognized fragment "${fragment.text}"; use name://value or a bare host:port target`
        });
      }
      for (const ref of extractValueRefs(fragment.text)) {
        if (!valueNameSet.has(ref)) {
          issues.push({
            line: lineNo,
            column,
            severity: 'warning',
            message: `引用的值块「${ref}」未定义，需在文件末尾添加 \`\`\`${ref} 块`,
            messageEn: `Value block "${ref}" is undefined; add a \`\`\`${ref} block at the end of the file`
          });
        }
      }
    }

    for (const op of operators) {
      const opIndex = rest.indexOf(op.raw);
      const opColumn = restColumn + Math.max(0, opIndex);
      if (!known.has(op.name)) {
        const unknownNames = new Set<string>([op.name]);
        // 未注册操作符的值里可能还藏着其他 name://，一并提示，避免只报第一个
        for (const match of op.value.matchAll(/(?:^|\s)([A-Za-z][\w-]*):\/\//g)) {
          if (!known.has(match[1])) unknownNames.add(match[1]);
        }
        for (const name of unknownNames) {
          issues.push({
            line: lineNo,
            column: opColumn,
            severity: 'error',
            message: `未知操作符「${name}」，可参考右侧操作符速查`,
            messageEn: `Unknown operator "${name}"; see the operator reference on the right`
          });
        }
      }
      for (const ref of extractValueRefs(op.value)) {
        if (!valueNameSet.has(ref)) {
          issues.push({
            line: lineNo,
            column: opColumn,
            severity: 'warning',
            message: `引用的值块「${ref}」未定义，需在文件末尾添加 \`\`\`${ref} 块`,
            messageEn: `Value block "${ref}" is undefined; add a \`\`\`${ref} block at the end of the file`
          });
        }
      }
      if ((op.name === 'statusCode' || op.name === 'delay') && !/^\d+$/.test(op.value.trim())) {
        issues.push({
          line: lineNo,
          column: opColumn,
          severity: 'error',
          message: `${op.name} 的值必须是数字`,
          messageEn: `${op.name} requires a numeric value`
        });
      }
      if ((op.name === 'reqHeaders' || op.name === 'resHeaders') && op.value.trim().startsWith('{')) {
        try {
          JSON.parse(op.value);
        } catch {
          issues.push({
            line: lineNo,
            column: opColumn,
            severity: 'warning',
            message: `${op.name} 以 { 开头但不是合法 JSON；若想用文本形式请写 key: value 换行格式`,
            messageEn: `${op.name} starts with { but is not valid JSON; for text use key: value on separate lines`
          });
        }
      }
      if ((op.name === 'reqReplace' || op.name === 'resReplace') && !op.value.includes('=')) {
        issues.push({
          line: lineNo,
          column: opColumn,
          severity: 'error',
          message: `${op.name} 需要替换目标，格式 /regex/flags=replacement`,
          messageEn: `${op.name} needs a replacement target: /regex/flags=replacement`
        });
      }
    }
  }

  if (inValueBlock) {
    issues.push({
      line: valueBlockStart,
      column: 1,
      severity: 'error',
      message: `值块 \`${valueBlockName}\` 没有闭合的 \`\`\``,
      messageEn: `Value block \`${valueBlockName}\` has no closing \`\`\``
    });
  }

  const errors = issues.filter((issue) => issue.severity === 'error');
  return {
    ok: errors.length === 0,
    issues: issues.sort((a, b) => a.line - b.line || a.column - b.column),
    ruleCount: set.rules.filter((rule) => rule.enabled).length,
    valueNames
  };
}

/**
 * 判断 URL 是否命中某条模式（供编辑器"用抓包测试规则"使用）。
 * 复用 compilePattern + matchRule，保证与运行时匹配行为一致。
 */
export function testPattern(pattern: string, url: string): boolean {
  try {
    return matchRule(
      { id: 'test', line: 0, raw: '', pattern, enabled: true, operators: [], group: undefined, ...compilePattern(pattern) } as ProxyRule,
      url
    );
  } catch {
    return false;
  }
}
