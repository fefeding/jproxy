/**
 * 规则编辑器组件（浏览器端）：透明 textarea 叠加高亮层。
 * - 语法着色（注释/分组/禁用/模式/正则/操作符/值/值引用/值块）
 * - 行号 + 错误/警告标记 + 点击查看问题
 * - Tab 缩进、Enter 继承缩进、Cmd/Ctrl+S 保存、Cmd/Ctrl+/ 注释切换
 * - 输入操作符名时自动补全
 * 与框架无关，控制台与 VSCode webview 共用。
 * @module ui/rule-editor
 */

import { isValueBlockOpen, tokenizeRuleLine } from './tokenize';
import type { RuleIssue } from '../rules/validate';

export interface OperatorRef {
  name: string;
  description: string;
}

export interface RuleEditorOptions {
  value?: string;
  /** 内置 + 自定义操作符参考，用于补全 */
  operators?: OperatorRef[];
  /** 异步校验，返回问题列表 */
  onValidate?: (raw: string) => Promise<RuleIssue[]>;
  onIssues?: (issues: RuleIssue[]) => void;
  onChange?: (raw: string) => void;
  onSave?: (raw: string) => void;
}

const LINE_HEIGHT = 22;

function escapeHtml(text: string): string {
  return text.replace(/[&<>"]/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[char] || char);
}

function highlightLineHtml(line: string): string {
  return (
    tokenizeRuleLine(line)
      .map((token) => `<span class="tk-${token.type}">${escapeHtml(token.text)}</span>`)
      .join('') || ' '
  );
}

export interface RuleEditor {
  getValue(): string;
  setValue(next: string): void;
  setIssues(issues: RuleIssue[]): void;
  goToLine(line: number): void;
  focus(): void;
  destroy(): void;
}

export function createRuleEditor(container: HTMLElement, options: RuleEditorOptions = {}): RuleEditor {
  let value = options.value ?? '';
  let issues: RuleIssue[] = [];

  const root = document.createElement('div');
  root.className = 'rule-editor';

  const gutter = document.createElement('div');
  gutter.className = 're-gutter';
  // 行号内容放在独立子层：滚动时只移动子层，gutter 自身的裁剪边界保持固定，
  // 否则底部若干行的行号会被随元素一起上移的 overflow:hidden 边界裁掉。
  const gutterInner = document.createElement('div');
  gutterInner.className = 're-gutter-inner';
  gutter.appendChild(gutterInner);

  const scroller = document.createElement('div');
  scroller.className = 're-scroller';

  const highlight = document.createElement('pre');
  highlight.className = 're-highlight';
  highlight.setAttribute('aria-hidden', 'true');

  const textarea = document.createElement('textarea');
  textarea.className = 're-input';
  textarea.spellcheck = false;
  textarea.setAttribute('autocapitalize', 'off');
  textarea.setAttribute('autocorrect', 'off');
  textarea.setAttribute('wrap', 'off');
  textarea.value = value;

  const tooltip = document.createElement('div');
  tooltip.className = 're-tooltip hidden';

  const completion = document.createElement('div');
  completion.className = 're-completion hidden';

  scroller.append(highlight, textarea, completion, tooltip);
  root.append(gutter, scroller);
  container.appendChild(root);

  const operators = (options.operators || []).map((item) => ({ ...item }));
  let completionItems: Array<{ label: string; detail: string; insert: string }> = [];
  let completionIndex = 0;
  let completionFrom = 0;

  function severityByLine(): Record<number, 'error' | 'warning'> {
    const map: Record<number, 'error' | 'warning'> = {};
    for (const issue of issues) {
      if (map[issue.line] === 'error') continue;
      map[issue.line] = issue.severity === 'error' ? 'error' : 'warning';
    }
    return map;
  }

  function render(): void {
    const lines = value.split('\n');
    const severity = severityByLine();
    const html: string[] = [];
    const gutterHtml: string[] = [];
    let inValue = false;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const lineNo = i + 1;
      const sev = severity[lineNo];
      const gutterClass = `re-line${sev ? ` re-line-${sev}` : ''}`;
      if (inValue) {
        html.push(`<div class="hl-line hl-value-body">${escapeHtml(line) || ' '}</div>`);
        gutterHtml.push(`<div class="${gutterClass}" data-line="${lineNo}">${lineNo}</div>`);
        if (line.trim() === '```') inValue = false;
        continue;
      }
      if (isValueBlockOpen(line)) {
        inValue = true;
        html.push(`<div class="hl-line hl-value-open">${highlightLineHtml(line)}</div>`);
      } else {
        const marker = sev === 'error' ? ' line-error' : sev === 'warning' ? ' line-warning' : '';
        html.push(`<div class="hl-line${marker}">${highlightLineHtml(line)}</div>`);
      }
      gutterHtml.push(
        `<div class="${gutterClass}" data-line="${lineNo}">${lineNo}${sev ? `<span class="re-dot ${sev}"></span>` : ''}</div>`
      );
    }
    highlight.innerHTML = html.join('');
    gutterInner.innerHTML = gutterHtml.join('');
    syncScroll();
  }

  function syncScroll(): void {
    highlight.style.transform = `translate(${-textarea.scrollLeft}px, ${-textarea.scrollTop}px)`;
    gutterInner.style.transform = `translateY(${-textarea.scrollTop}px)`;
  }

  let validateTimer: ReturnType<typeof setTimeout> | undefined;
  function scheduleValidate(): void {
    if (!options.onValidate) return;
    clearTimeout(validateTimer);
    validateTimer = setTimeout(() => {
      Promise.resolve(options.onValidate!(value))
        .then((result) => {
          issues = result || [];
          render();
          options.onIssues?.(issues);
        })
        .catch(() => undefined);
    }, 250);
  }

  function notifyChange(): void {
    options.onChange?.(value);
    scheduleValidate();
  }

  function insertText(text: string): void {
    const start = textarea.selectionStart;
    const end = textarea.selectionEnd;
    textarea.value = textarea.value.slice(0, start) + text + textarea.value.slice(end);
    textarea.selectionStart = textarea.selectionEnd = start + text.length;
    value = textarea.value;
    render();
    notifyChange();
  }

  function toggleComment(): void {
    const start = textarea.selectionStart;
    const end = textarea.selectionEnd;
    const text = textarea.value;
    const lineStart = text.lastIndexOf('\n', start - 1) + 1;
    let lineEnd = text.indexOf('\n', end);
    if (lineEnd === -1) lineEnd = text.length;
    const lines = text.slice(lineStart, lineEnd).split('\n');
    const allCommented = lines.every((line) => !line.trim() || line.trim().startsWith('#'));
    const next = lines
      .map((line) => (!line.trim() ? line : allCommented ? line.replace(/^(\s*)#\s?/, '$1') : line.replace(/^(\s*)/, '$1# ')))
      .join('\n');
    textarea.value = text.slice(0, lineStart) + next + text.slice(lineEnd);
    textarea.selectionStart = lineStart;
    textarea.selectionEnd = lineStart + next.length;
    value = textarea.value;
    render();
    notifyChange();
  }

  function caretCoords(position: number): { left: number; bottom: number } {
    const mirror = document.createElement('div');
    const style = getComputedStyle(textarea);
    for (const prop of ['fontFamily', 'fontSize', 'fontWeight', 'lineHeight', 'letterSpacing', 'paddingLeft', 'paddingTop', 'borderLeftWidth', 'borderTopWidth'] as const) {
      mirror.style.setProperty(prop.replace(/[A-Z]/g, (char) => `-${char.toLowerCase()}`), style[prop]);
    }
    mirror.style.position = 'absolute';
    mirror.style.visibility = 'hidden';
    mirror.style.whiteSpace = 'pre';
    mirror.style.width = `${textarea.clientWidth}px`;
    mirror.textContent = textarea.value.slice(0, position);
    const span = document.createElement('span');
    span.textContent = textarea.value.slice(position) || '.';
    mirror.appendChild(span);
    document.body.appendChild(mirror);
    const rect = span.getBoundingClientRect();
    document.body.removeChild(mirror);
    return { left: rect.left, bottom: rect.bottom };
  }

  function showCompletion(): void {
    const caret = textarea.selectionStart;
    const lineStart = textarea.value.lastIndexOf('\n', caret - 1) + 1;
    const textBefore = textarea.value.slice(lineStart, caret);
    const match = /([A-Za-z][\w-]*)$/.exec(textBefore);
    if (!match) return hideCompletion();
    const before = textBefore.slice(0, textBefore.length - match[1].length);
    // 只有在行首空白之后（即匹配模式位置）或另一个操作符之后才补全
    if (before.trim() && !/\s$/.test(before)) return hideCompletion();
    const typed = match[1].toLowerCase();
    const candidates: Array<{ label: string; detail: string; insert: string }> = [];
    for (const item of operators) {
      if (item.name.toLowerCase().startsWith(typed)) candidates.push({ label: item.name, detail: item.description, insert: `${item.name}://` });
    }
    if (!candidates.length) return hideCompletion();
    completionItems = candidates;
    completionIndex = 0;
    completionFrom = caret - match[1].length;
    const coords = caretCoords(caret);
    const scrollerRect = scroller.getBoundingClientRect();
    completion.style.left = `${coords.left - scrollerRect.left}px`;
    completion.style.top = `${coords.bottom - scrollerRect.top + scroller.scrollTop}px`;
    completion.classList.remove('hidden');
    renderCompletion();
  }

  function renderCompletion(): void {
    completion.innerHTML = '';
    completionItems.forEach((item, index) => {
      const row = document.createElement('div');
      row.className = `re-completion-item${index === completionIndex ? ' active' : ''}`;
      const name = document.createElement('span');
      name.className = 're-completion-name';
      name.textContent = item.label;
      const detail = document.createElement('span');
      detail.className = 're-completion-detail';
      detail.textContent = item.detail;
      row.append(name, detail);
      row.addEventListener('mousedown', (event) => {
        event.preventDefault();
        completionIndex = index;
        applyCompletion();
      });
      completion.appendChild(row);
    });
  }

  function applyCompletion(): void {
    const item = completionItems[completionIndex];
    if (!item) return;
    textarea.value = textarea.value.slice(0, completionFrom) + item.insert + textarea.value.slice(textarea.selectionStart);
    textarea.selectionStart = textarea.selectionEnd = completionFrom + item.insert.length;
    value = textarea.value;
    hideCompletion();
    render();
    notifyChange();
    textarea.focus();
  }

  function hideCompletion(): void {
    completion.classList.add('hidden');
    completionItems = [];
  }

  function showTooltip(lineNo: number): void {
    const messages = issues.filter((issue) => issue.line === lineNo).map((issue) => issue.message);
    if (!messages.length) return;
    tooltip.textContent = messages.join('\n');
    tooltip.classList.remove('hidden');
    tooltip.style.top = `${(lineNo - 1) * LINE_HEIGHT - textarea.scrollTop + 6}px`;
  }

  textarea.addEventListener('input', () => {
    value = textarea.value;
    render();
    notifyChange();
  });
  textarea.addEventListener('scroll', syncScroll);
  textarea.addEventListener('blur', () => setTimeout(hideCompletion, 120));
  textarea.addEventListener('keydown', (event) => {
    const completionOpen = completionItems.length > 0;
    if (completionOpen) {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        completionIndex = (completionIndex + (event.key === 'ArrowDown' ? 1 : -1) + completionItems.length) % completionItems.length;
        renderCompletion();
        return;
      }
      if (event.key === 'Enter' || event.key === 'Tab') {
        event.preventDefault();
        applyCompletion();
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        hideCompletion();
        return;
      }
    }
    if (event.key === 'Tab') {
      event.preventDefault();
      insertText('  ');
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      const caret = textarea.selectionStart;
      const lineStart = textarea.value.lastIndexOf('\n', caret - 1) + 1;
      const indent = /^\s*/.exec(textarea.value.slice(lineStart, caret))?.[0] || '';
      insertText(`\n${indent}`);
      return;
    }
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') {
      event.preventDefault();
      options.onSave?.(value);
      return;
    }
    if ((event.metaKey || event.ctrlKey) && event.key === '/') {
      event.preventDefault();
      toggleComment();
      return;
    }
    setTimeout(showCompletion, 0);
  });

  gutter.addEventListener('click', (event) => {
    const target = (event.target as HTMLElement).closest('.re-line') as HTMLElement | null;
    if (!target) return;
    const lineNo = Number(target.dataset.line);
    const lineIssues = issues.filter((issue) => issue.line === lineNo);
    if (!lineIssues.length) return;
    showTooltip(lineNo);
  });
  gutter.addEventListener('mouseleave', () => tooltip.classList.add('hidden'));

  render();

  return {
    getValue: () => value,
    setValue(next) {
      if (next === value) return;
      const position = textarea.selectionStart;
      value = next;
      textarea.value = next;
      textarea.selectionStart = textarea.selectionEnd = Math.min(position, next.length);
      render();
      scheduleValidate();
    },
    setIssues(next) {
      issues = next;
      render();
    },
    goToLine(line) {
      const lines = value.split('\n');
      let offset = 0;
      for (let i = 0; i < line - 1 && i < lines.length; i++) offset += lines[i].length + 1;
      textarea.focus();
      textarea.setSelectionRange(offset, offset);
      textarea.scrollTop = Math.max(0, (line - 3) * LINE_HEIGHT);
      syncScroll();
    },
    focus: () => textarea.focus(),
    destroy() {
      clearTimeout(validateTimer);
      root.remove();
    }
  };
}
