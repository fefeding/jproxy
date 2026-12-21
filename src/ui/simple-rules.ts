/**
 * 规则简单配置视图：用表单编辑常用规则，输出标准规则文本。
 * 它是文本规则的另一种编辑方式，保存与校验仍走原有流程。
 * @module ui/simple-rules
 */

import { parseRules } from '../rules/parser';
import { t } from './i18n';

export interface SimpleRuleRow {
  enabled: boolean;
  pattern: string;
  target: string;
  reqHeaders: string;
  resHeaders: string;
  statusCode: string;
  delay: string;
  file: string;
  resBody: string;
  extra: string;
}

type TextField = Exclude<keyof SimpleRuleRow, 'enabled'>;

const TEXT_FIELDS: TextField[] = ['pattern', 'target', 'reqHeaders', 'resHeaders', 'statusCode', 'delay', 'file', 'resBody', 'extra'];
const BODY_BLOCK_PREFIX = 'simpleBody_';

export interface SimpleRuleEditor {
  getValue(): string;
  setValue(raw: string): void;
  /** 语言切换后重绘表单文案 */
  refresh(): void;
  destroy(): void;
}

interface ParsedSimpleRules {
  rows: SimpleRuleRow[];
  preamble: string;
  valueBlocks: string;
}

function emptyRow(): SimpleRuleRow {
  return { enabled: true, pattern: '', target: '', reqHeaders: '', resHeaders: '', statusCode: '', delay: '', file: '', resBody: '', extra: '' };
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

/** 从规则文本中摘出值块，原样保留，避免简单模式改坏 {name} 引用 */
function splitValueBlocks(raw: string): { body: string; blocks: string } {
  const body: string[] = [];
  const blocks: string[] = [];
  let inBlock = false;
  for (const line of raw.split('\n')) {
    if (inBlock) {
      blocks.push(line);
      if (line.trim() === '```') inBlock = false;
      continue;
    }
    if (/^\s*```[\w.-]+\s*$/.test(line)) {
      inBlock = true;
      blocks.push(line);
      continue;
    }
    body.push(line);
  }
  return { body: body.join('\n'), blocks: blocks.join('\n') };
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"]/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[char] || char);
}

function isJson(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

function formatJsonInput(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  try {
    return JSON.stringify(JSON.parse(trimmed), null, 2);
  } catch {
    return raw;
  }
}

function compactJsonInput(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return JSON.stringify(parsed);
  } catch {
    /* 保留原文本，让用户看到错误提示 */
  }
  return trimmed.replace(/\s*[\r\n]+\s*/g, ' ');
}

function looksLikeBrokenJson(raw: string): boolean {
  const trimmed = raw.trim();
  return /^[{[]/.test(trimmed) && !isJson(trimmed);
}

function highlightJson(text: string): string {
  const html: string[] = [];
  const pattern = /("(?:\\.|[^"\\])*")(\s*:)?|\b(true|false|null)\b|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|([{}\[\],:])/g;
  let last = 0;
  for (const match of text.matchAll(pattern)) {
    const start = match.index ?? 0;
    html.push(escapeHtml(text.slice(last, start)));
    if (match[1]) {
      html.push(`<span class="simple-json-${match[2] ? 'key' : 'string'}">${escapeHtml(match[1])}</span>`);
      if (match[2]) html.push(escapeHtml(match[2]));
    } else if (match[3]) {
      html.push(`<span class="simple-json-literal">${match[3]}</span>`);
    } else if (match[4]) {
      html.push(`<span class="simple-json-number">${match[4]}</span>`);
    } else {
      html.push(`<span class="simple-json-punct">${escapeHtml(match[5])}</span>`);
    }
    last = start + match[0].length;
  }
  html.push(escapeHtml(text.slice(last)));
  return html.join('') || ' ';
}

function highlightBody(text: string): string {
  if (isJson(text)) return highlightJson(text);
  return escapeHtml(text).replace(/\{[\w.-]+\}/g, (match) => `<span class="tk-ref">${match}</span>`) || ' ';
}

/** 把简单编辑器生成的响应体值块从用户值块中分离，供响应体字段还原 */
function extractBodyBlocks(blocks: string): { blocks: string; bodies: Map<string, string> } {
  const lines = blocks.split('\n');
  const kept: string[] = [];
  const bodies = new Map<string, string>();
  let i = 0;
  while (i < lines.length) {
    const match = new RegExp(`^\`\`\`(${BODY_BLOCK_PREFIX}[\\w.-]+)\\s*$`).exec(lines[i].trim());
    if (!match) {
      kept.push(lines[i]);
      i += 1;
      continue;
    }
    const bodyLines: string[] = [];
    i += 1;
    while (i < lines.length && lines[i].trim() !== '```') {
      bodyLines.push(lines[i]);
      i += 1;
    }
    if (i < lines.length) i += 1;
    bodies.set(match[1], bodyLines.join('\n'));
  }
  return { blocks: kept.join('\n'), bodies };
}

export function parseSimpleRules(raw: string): ParsedSimpleRules {
  const { body, blocks } = splitValueBlocks(raw);
  const { blocks: userBlocks, bodies } = extractBodyBlocks(blocks);
  const preamble: string[] = [];
  const ruleLines: string[] = [];
  for (const line of body.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('#') || trimmed.startsWith('@')) preamble.push(line);
    else ruleLines.push(line);
  }

  const set = parseRules(ruleLines.join('\n'), 'simple');
  const resolvedBodyNames = new Set<string>();
  const rows = set.rules.map((rule) => {
    const row = emptyRow();
    row.enabled = rule.enabled;
    row.pattern = rule.pattern;
    const extras: string[] = [];
    for (const op of rule.operators) {
      const value = op.value;
      if (op.name === 'target') row.target = value;
      else if (op.name === 'reqHeaders') row.reqHeaders = value;
      else if (op.name === 'resHeaders') row.resHeaders = value;
      else if (op.name === 'statusCode') row.statusCode = value;
      else if (op.name === 'delay') row.delay = value;
      else if (op.name === 'file') row.file = value;
      else if (op.name === 'resBody') {
        const ref = new RegExp(`^\\{(${BODY_BLOCK_PREFIX}[\\w.-]+)\\}$`).exec(value);
        if (ref && bodies.has(ref[1])) {
          row.resBody = bodies.get(ref[1])!;
          resolvedBodyNames.add(ref[1]);
        } else {
          row.resBody = value;
        }
      }
      else extras.push(`${op.name}://${value}`);
    }
    row.extra = extras.join('  ');
    return row;
  });
  const orphanBodies = Array.from(bodies.entries())
    .filter(([name]) => !resolvedBodyNames.has(name))
    .map(([name, body]) => `\`\`\`${name}\n${body}\n\`\`\``)
    .join('\n\n');
  return {
    rows,
    preamble: preamble.join('\n'),
    valueBlocks: [userBlocks.trim(), orphanBodies].filter(Boolean).join('\n\n')
  };
}

export function serializeSimpleRules(rows: SimpleRuleRow[], preamble: string, valueBlocks: string): string {
  const lines: string[] = [];
  if (preamble.trim()) lines.push(...preamble.split('\n'));
  const usedNames = new Set(Array.from(valueBlocks.matchAll(/^```(simpleBody_[\w.-]+)\s*$/gm), (match) => match[1]));
  const bodyBlocks: string[] = [];
  for (let index = 0; index < rows.length; index++) {
    const row = rows[index];
    const pattern = row.pattern.trim();
    if (!pattern) continue;
    const parts: string[] = [];
    const append = (name: string, value: string) => {
      const trimmed = value.trim();
      if (!trimmed) return;
      parts.push(trimmed.startsWith(`${name}://`) ? trimmed : `${name}://${trimmed}`);
    };
    if (row.target.trim()) parts.push(row.target.trim());
    append('reqHeaders', compactJsonInput(row.reqHeaders));
    append('resHeaders', compactJsonInput(row.resHeaders));
    append('statusCode', row.statusCode);
    append('delay', row.delay);
    append('file', row.file);
    const body = row.resBody.trim();
    if (body) {
      if (/[\r\n]/.test(body)) {
        let name = `${BODY_BLOCK_PREFIX}${index + 1}`;
        while (usedNames.has(name)) name = `${name}_`;
        usedNames.add(name);
        bodyBlocks.push(`\`\`\`${name}\n${row.resBody.replace(/\r\n/g, '\n')}\n\`\`\``);
        append('resBody', `{${name}}`);
      } else {
        append('resBody', body);
      }
    }
    if (row.extra.trim()) parts.push(row.extra.trim());
    lines.push(`${row.enabled ? '' : '!'}${pattern}${parts.length ? `  ${parts.join('  ')}` : ''}`);
  }
  const blocks = [valueBlocks.trim(), ...bodyBlocks].filter(Boolean).join('\n\n');
  const text = lines.join('\n');
  return blocks ? `${text}\n\n${blocks}\n` : `${text}\n`;
}

export function createSimpleRuleEditor(
  container: HTMLElement,
  options: { onChange?: (raw: string) => void } = {}
): SimpleRuleEditor {
  let rows: SimpleRuleRow[] = [];
  let preamble = '';
  let valueBlocks = '';
  let raw = '';
  /** 展开状态属于视图，不参与规则文本序列化；默认全部收起，重新解析后仅恢复此前展开过的行 */
  const expandedRows = new WeakSet<SimpleRuleRow>();

  function emit(): void {
    raw = serializeSimpleRules(rows, preamble, valueBlocks);
    options.onChange?.(raw);
  }

  function rowSignature(row: SimpleRuleRow): string {
    return [row.enabled ? '1' : '0', ...TEXT_FIELDS.map((key) => row[key])].join('\u0000');
  }

  function ruleSummary(row: SimpleRuleRow): string {
    const pattern = row.pattern.trim() || t('rules.simpleSummaryEmpty');
    const target = row.target.trim();
    const details: string[] = [];
    if (row.statusCode.trim()) details.push(row.statusCode.trim());
    if (row.delay.trim()) details.push(`${row.delay.trim()}ms`);
    const base = target ? `${pattern} → ${target}` : pattern;
    return details.length ? `${base} · ${details.join(' · ')}` : base;
  }

  function makeField(row: SimpleRuleRow, key: TextField, labelKey: string, placeholderKey: string, wide = false): HTMLElement {
    const wrap = el('label', `simple-field${wide ? ' wide' : ''}`);
    wrap.appendChild(el('span', 'label', t(labelKey)));
    const input = el('input', 'field');
    input.value = row[key];
    input.placeholder = t(placeholderKey);
    input.spellcheck = false;
    input.addEventListener('input', () => {
      row[key] = input.value;
      emit();
    });
    wrap.appendChild(input);
    return wrap;
  }

  function makeCodeField(
    row: SimpleRuleRow,
    key: TextField,
    labelKey: string,
    placeholderKey: string,
    mode: 'json' | 'body'
  ): HTMLElement {
    const wrap = el('div', `simple-field code${mode === 'body' ? ' body' : ''} wide`);
    const labelRow = el('div', 'simple-field-label');
    labelRow.appendChild(el('span', 'label', t(labelKey)));
    const error = el('span', 'simple-code-error');
    labelRow.appendChild(error);
    wrap.appendChild(labelRow);

    const box = el('div', `simple-code ${mode}`);
    const highlight = el('pre', 'simple-code-hl');
    highlight.setAttribute('aria-hidden', 'true');
    const input = el('textarea', 'simple-code-input');
    input.spellcheck = false;
    input.placeholder = t(placeholderKey);
    input.setAttribute('wrap', 'off');
    input.value = formatJsonInput(row[key]);

    const syncScroll = () => {
      highlight.style.transform = `translate(${-input.scrollLeft}px, ${-input.scrollTop}px)`;
    };
    const updateHighlight = () => {
      highlight.innerHTML = `${(mode === 'json' ? highlightJson : highlightBody)(input.value)}\n`;
      syncScroll();
      if (mode === 'json') error.textContent = looksLikeBrokenJson(input.value) ? t('rules.simpleInvalidJson') : '';
    };
    input.addEventListener('input', () => {
      row[key] = input.value;
      updateHighlight();
      emit();
    });
    input.addEventListener('scroll', syncScroll);
    box.append(highlight, input);
    wrap.appendChild(box);
    updateHighlight();
    return wrap;
  }

  function renderRow(row: SimpleRuleRow, index: number): HTMLElement {
    const expanded = expandedRows.has(row);
    const card = el('div', expanded ? 'simple-row' : 'simple-row collapsed');
    const head = el('div', 'simple-row-head');
    const toggleCollapse = () => {
      if (expandedRows.has(row)) expandedRows.delete(row);
      else expandedRows.add(row);
      render();
    };
    head.addEventListener('click', toggleCollapse);
    const enabled = el('input') as HTMLInputElement;
    enabled.type = 'checkbox';
    enabled.checked = row.enabled;
    enabled.title = t('rules.simpleEnabled');
    enabled.addEventListener('click', (event) => event.stopPropagation());
    enabled.addEventListener('change', () => {
      row.enabled = enabled.checked;
      emit();
    });
    const label = el('span', 'simple-index', t('rules.simpleRuleLabel', { n: index + 1 }));
    const summaryText = ruleSummary(row);
    const summary = el('span', 'simple-summary', summaryText);
    summary.title = summaryText;
    const remove = el('button', 'btn sm danger', t('rules.simpleDelete'));
    remove.addEventListener('click', (event) => {
      event.stopPropagation();
      rows.splice(index, 1);
      render();
      emit();
    });
    const toggle = el('button', 'simple-toggle', expanded ? '▾' : '▸') as HTMLButtonElement;
    toggle.type = 'button';
    toggle.title = t(expanded ? 'rules.simpleCollapse' : 'rules.simpleExpand');
    toggle.setAttribute('aria-label', toggle.title);
    toggle.setAttribute('aria-expanded', String(expanded));
    toggle.addEventListener('click', (event) => {
      event.stopPropagation();
      toggleCollapse();
    });
    head.append(enabled, label, summary, el('span', 'spacer'), remove, toggle);
    card.appendChild(head);

    const grid = el('div', 'simple-grid');
    grid.append(
      makeField(row, 'pattern', 'rules.simplePattern', 'rules.simplePatternPlaceholder', true),
      makeField(row, 'target', 'rules.simpleTarget', 'rules.simpleTargetPlaceholder', true),
      makeCodeField(row, 'reqHeaders', 'rules.simpleReqHeaders', 'rules.simpleReqHeadersPlaceholder', 'json'),
      makeCodeField(row, 'resHeaders', 'rules.simpleResHeaders', 'rules.simpleResHeadersPlaceholder', 'json'),
      makeField(row, 'statusCode', 'rules.simpleStatusCode', 'rules.simpleStatusCodePlaceholder'),
      makeField(row, 'delay', 'rules.simpleDelay', 'rules.simpleDelayPlaceholder'),
      makeField(row, 'file', 'rules.simpleFile', 'rules.simpleFilePlaceholder', true),
      makeCodeField(row, 'resBody', 'rules.simpleResBody', 'rules.simpleResBodyPlaceholder', 'body'),
      makeField(row, 'extra', 'rules.simpleExtra', 'rules.simpleExtraPlaceholder', true)
    );
    card.appendChild(grid);
    return card;
  }

  function render(): void {
    container.innerHTML = '';
    container.appendChild(el('p', 'simple-hint', t('rules.simpleHint')));

    const list = el('div', 'simple-list');
    for (let i = 0; i < rows.length; i++) list.appendChild(renderRow(rows[i], i));
    if (!rows.length) list.appendChild(el('div', 'issue-empty', t('rules.simpleNoRules')));
    container.appendChild(list);

    const add = el('button', 'btn sm', `+ ${t('rules.simpleAdd')}`);
    add.addEventListener('click', () => {
      const row = emptyRow();
      expandedRows.add(row); // 新增规则默认展开，便于直接填写
      rows.push(row);
      render();
      emit();
    });
    container.appendChild(add);

    const values = el('div', 'simple-values');
    values.appendChild(el('h3', undefined, t('rules.simpleValues')));
    values.appendChild(el('p', 'sub', t('rules.simpleValuesHint')));
    const area = el('textarea');
    area.spellcheck = false;
    area.value = valueBlocks;
    area.addEventListener('input', () => {
      valueBlocks = area.value;
      emit();
    });
    values.appendChild(area);
    container.appendChild(values);
  }

  function setValue(next: string): void {
    if (next === raw) return;
    const previousExpanded = new Set(rows.filter((row) => expandedRows.has(row)).map(rowSignature));
    const parsed = parseSimpleRules(next);
    rows = parsed.rows.map((row) => {
      if (previousExpanded.has(rowSignature(row))) expandedRows.add(row);
      return row;
    });
    preamble = parsed.preamble;
    valueBlocks = parsed.valueBlocks;
    raw = next;
    render();
  }

  return {
    getValue: () => raw,
    setValue,
    refresh: render,
    destroy() {
      container.innerHTML = '';
    }
  };
}
