/** 轻量代码美化：JSON / CSS / HTML / JS，纯字符串处理，不引入外部依赖 @module ui/format */

import type { CodeLanguage } from './highlight';

export function formatCode(text: string, language: CodeLanguage): string {
  if (!text) return text;
  switch (language) {
    case 'json':
      return formatJson(text);
    case 'css':
      return formatBraced(text, false);
    case 'js':
      return formatBraced(text, true);
    case 'html':
      return formatHtml(text);
    default:
      return text;
  }
}

function formatJson(text: string): string {
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return text;
  }
}

/** CSS / JS 通用花括号与分号缩进；跳过字符串与注释，避免破坏字面量 */
function formatBraced(text: string, isJs: boolean): string {
  const src = text.replace(/\r\n?/g, '\n');
  const n = src.length;
  let out = '';
  let indent = 0;
  let parens = 0;
  let i = 0;
  let atLineStart = true;
  const pad = () => '  '.repeat(indent);
  const skipSpace = () => {
    while (i < n && /\s/.test(src[i])) i += 1;
  };
  const emit = (value: string) => {
    if (!value) return;
    if (atLineStart) {
      out += pad();
      atLineStart = false;
    }
    out += value;
  };
  const newLine = () => {
    out = out.replace(/[ \t]+$/, '');
    if (!out.endsWith('\n')) out += '\n';
    atLineStart = true;
  };

  while (i < n) {
    const ch = src[i];
    if (ch === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2);
      const stop = end < 0 ? n : end + 2;
      emit(src.slice(i, stop));
      i = stop;
      newLine();
      continue;
    }
    if (isJs && ch === '/' && src[i + 1] === '/') {
      const end = src.indexOf('\n', i + 2);
      const stop = end < 0 ? n : end;
      emit(src.slice(i, stop));
      i = stop;
      newLine();
      continue;
    }
    if (ch === '"' || ch === "'" || (isJs && ch === '`')) {
      const quote = ch;
      let j = i + 1;
      while (j < n) {
        if (src[j] === '\\') {
          j += 2;
          continue;
        }
        if (src[j] === quote) {
          j += 1;
          break;
        }
        j += 1;
      }
      emit(src.slice(i, j));
      i = j;
      continue;
    }
    if (ch === '{') {
      if (!atLineStart && !/[\s{(\[]$/.test(out)) out += ' ';
      emit('{');
      i += 1;
      indent += 1;
      newLine();
      skipSpace();
      continue;
    }
    if (ch === '}') {
      indent = Math.max(0, indent - 1);
      if (!atLineStart) newLine();
      emit('}');
      i += 1;
      skipSpace();
      if (i < n && /[;,)]/.test(src[i])) atLineStart = false;
      else newLine();
      continue;
    }
    if (ch === ';' && parens === 0) {
      emit(';');
      i += 1;
      newLine();
      skipSpace();
      continue;
    }
    if (ch === '(') parens += 1;
    if (ch === ')') parens = Math.max(0, parens - 1);
    if (!isJs && indent > 0 && ch === ':') {
      emit(': ');
      i += 1;
      skipSpace();
      continue;
    }
    if (ch === '\n') {
      newLine();
      skipSpace();
      continue;
    }
    if (/\s/.test(ch)) {
      skipSpace();
      if (!atLineStart) out += ' ';
      continue;
    }
    emit(ch);
    i += 1;
  }
  return out.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

const VOID_TAGS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);

function formatHtml(text: string): string {
  const src = text.replace(/\r\n?/g, '\n').trim();
  if (!src) return src;
  const tokenRe = /<!--[\s\S]*?-->|<!DOCTYPE[^>]*>|<\/?[a-zA-Z][^>]*>|[^<]+/gi;
  let indent = 0;
  let rawTag = '';
  const lines: string[] = [];
  for (const match of src.matchAll(tokenRe)) {
    const token = match[0].trim();
    if (!token) continue;
    if (rawTag) {
      lines.push('  '.repeat(indent) + token);
      if (new RegExp(`^</${rawTag}\\b`, 'i').test(token)) rawTag = '';
      continue;
    }
    if (token.startsWith('<!--') || token.startsWith('<!DOCTYPE')) {
      lines.push('  '.repeat(indent) + token);
      continue;
    }
    if (token.startsWith('</')) {
      indent = Math.max(0, indent - 1);
      lines.push('  '.repeat(indent) + token);
      continue;
    }
    if (token.startsWith('<')) {
      lines.push('  '.repeat(indent) + token);
      const name = /^<([a-zA-Z][\w:-]*)/.exec(token)?.[1]?.toLowerCase() || '';
      const selfClosing = /\/$/.test(token) || VOID_TAGS.has(name);
      if (!selfClosing) {
        if (name === 'pre' || name === 'script' || name === 'style') rawTag = name;
        else indent += 1;
      }
      continue;
    }
    const collapsed = token.replace(/\s+/g, ' ').trim();
    if (collapsed) lines.push('  '.repeat(indent) + collapsed);
  }
  return lines.join('\n');
}
