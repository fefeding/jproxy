/** 响应正文轻量语法高亮：JSON / CSS / HTML / JS，输出安全转义的 HTML @module ui/highlight */

export type CodeLanguage = 'json' | 'css' | 'html' | 'js' | 'text';

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function detectLanguage(mime: string, text: string): CodeLanguage {
  const base = (mime || '').split(';')[0].trim().toLowerCase();
  if (base.includes('json') || /\+json$/.test(base)) return 'json';
  if (base.includes('css')) return 'css';
  if (base.includes('html') || base.includes('xml') || base.includes('svg')) return 'html';
  if (/javascript|ecmascript|typescript/.test(base)) return 'js';
  const trimmed = text.trimStart();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) return 'json';
  if (trimmed.startsWith('<')) return 'html';
  return 'text';
}

function highlightTokens(text: string, regex: RegExp, classify: (match: RegExpExecArray) => string): string {
  let out = '';
  let last = 0;
  for (const match of text.matchAll(regex)) {
    const start = match.index ?? 0;
    out += escapeHtml(text.slice(last, start));
    out += `<span class="hl-${classify(match)}">${escapeHtml(match[0])}</span>`;
    last = start + match[0].length;
  }
  return out + escapeHtml(text.slice(last));
}

const JSON_RE = /"(?:\\.|[^"\\])*"(\s*:)?|\b(?:true|false|null)\b|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g;
const CSS_RE =
  /\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|@[\w-]+|[-a-zA-Z]+(?=\s*:)|#[0-9a-fA-F]{3,8}\b|\b\d+(?:\.\d+)?(?:px|em|rem|%|s|ms|vh|vw|pt|deg|fr)?\b/g;
const HTML_RE =
  /<!--[\s\S]*?-->|<!DOCTYPE[^>]*>|<\/?[a-zA-Z][\w:-]*|\/?>|[\w:-]+(?=\s*=)|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g;
const JS_RE =
  /\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\b(?:const|let|var|function|return|if|else|for|while|class|new|import|export|from|default|async|await|try|catch|throw|typeof|true|false|null|undefined)\b|\b\d+(?:\.\d+)?\b/g;

export function highlightCode(text: string, language: CodeLanguage): string {
  switch (language) {
    case 'json':
      return highlightTokens(text, JSON_RE, (match) =>
        match[0].startsWith('"') ? (match[1] ? 'key' : 'string') : /^(true|false|null)$/.test(match[0]) ? 'bool' : 'number'
      );
    case 'css':
      return highlightTokens(text, CSS_RE, (match) => {
        const token = match[0];
        if (token.startsWith('/*')) return 'comment';
        if (token.startsWith('"') || token.startsWith("'")) return 'string';
        if (token.startsWith('@')) return 'keyword';
        if (token.startsWith('#')) return 'number';
        if (/^\d/.test(token)) return 'number';
        return 'prop';
      });
    case 'html':
      return highlightTokens(text, HTML_RE, (match) => {
        const token = match[0];
        if (token.startsWith('<!--') || token.startsWith('<!DOCTYPE')) return 'comment';
        if (token.startsWith('<') || token === '>' || token === '/>') return 'tag';
        if (token.startsWith('"') || token.startsWith("'")) return 'string';
        return 'attr';
      });
    case 'js':
      return highlightTokens(text, JS_RE, (match) => {
        const token = match[0];
        if (token.startsWith('//') || token.startsWith('/*')) return 'comment';
        if (/^["'`]/.test(token)) return 'string';
        if (/^\d/.test(token)) return 'number';
        return 'keyword';
      });
    default:
      return escapeHtml(text);
  }
}
