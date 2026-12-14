/**
 * 规则文本 token 化：把一行规则拆成带位置的 token，供高亮与补全共用。
 * 纯函数，Node 与浏览器两端都可运行。
 * @module ui/tokenize
 */

export type TokenType =
  | 'ws'
  | 'comment'
  | 'group'
  | 'disabled'
  | 'pattern'
  | 'wildcard'
  | 'regex'
  | 'operator'
  | 'operatorSep'
  | 'value'
  | 'ref'
  | 'valueBlock';

export interface Token {
  type: TokenType;
  text: string;
  start: number;
  end: number;
}

const VALUE_BLOCK_OPEN = /^```\s*[\w.-]*\s*$/;
const OPERATOR_RE = /(\s*)([A-Za-z][\w-]*)(:\/\/)/g;
const REF_RE = /\{([^{}]+)\}/g;

/** 判断一行是否是值块的开始（```name） */
export function isValueBlockOpen(line: string): boolean {
  return VALUE_BLOCK_OPEN.test(line.trim());
}

export function tokenizeRuleLine(line: string): Token[] {
  const tokens: Token[] = [];
  const trimmed = line.trimStart();
  const indent = line.length - trimmed.length;
  const push = (type: TokenType, text: string, start: number) => {
    if (text) tokens.push({ type, text, start, end: start + text.length });
  };
  if (indent) push('ws', line.slice(0, indent), 0);
  if (!trimmed) return tokens;
  if (trimmed.startsWith('#')) {
    push('comment', trimmed, indent);
    return tokens;
  }
  if (trimmed.startsWith('@')) {
    push('group', trimmed, indent);
    return tokens;
  }
  if (isValueBlockOpen(trimmed)) {
    push('valueBlock', trimmed, indent);
    return tokens;
  }

  let cursor = indent;
  if (trimmed.startsWith('!')) {
    push('disabled', '!', cursor);
    cursor += 1;
    while (cursor < line.length && /\s/.test(line[cursor])) {
      push('ws', line[cursor], cursor);
      cursor++;
    }
  }

  const head = /^\/(?:\\.|[^/\\\n])+\/[gimsuy]*|^\S+/.exec(line.slice(cursor));
  if (head) {
    const text = head[0];
    push(text.startsWith('/') ? 'regex' : text === '*' ? 'wildcard' : 'pattern', text, cursor);
    cursor += text.length;
  }

  const rest = line.slice(cursor);
  let lastIndex = 0;
  for (const match of rest.matchAll(OPERATOR_RE)) {
    const matchStart = match.index ?? 0;
    const whitespace = match[1];
    if (matchStart > lastIndex) {
      push('value', rest.slice(lastIndex, matchStart), cursor + lastIndex);
    } else if (whitespace) {
      push('ws', whitespace, cursor + matchStart);
    }
    const nameStart = cursor + matchStart + whitespace.length;
    push('operator', match[2], nameStart);
    push('operatorSep', '://', nameStart + match[2].length);
    lastIndex = matchStart + match[0].length;
  }
  if (lastIndex < rest.length) {
    const valueText = rest.slice(lastIndex);
    const valueStart = cursor + lastIndex;
    let valueCursor = 0;
    for (const ref of valueText.matchAll(REF_RE)) {
      const refStart = ref.index ?? 0;
      if (refStart > valueCursor) push('value', valueText.slice(valueCursor, refStart), valueStart + valueCursor);
      push('ref', ref[0], valueStart + refStart);
      valueCursor = refStart + ref[0].length;
    }
    if (valueCursor < valueText.length) push('value', valueText.slice(valueCursor), valueStart + valueCursor);
  }
  return tokens;
}
