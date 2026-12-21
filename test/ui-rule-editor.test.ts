import { beforeAll, describe, expect, it } from 'vitest';

/** 极简 DOM stub：只覆盖 createRuleEditor 在 render/syncScroll 路径上用到的节点操作。 */
class StubNode {
  tagName: string;
  className = '';
  textContent = '';
  private _html = '';
  get innerHTML(): string {
    return this._html;
  }
  set innerHTML(value: string) {
    this._html = value;
    if (value === '') this.children = [];
  }
  value = '';
  spellcheck = false;
  children: StubNode[] = [];
  attrs: Record<string, string> = {};
  style: Record<string, string> = {};
  scrollLeft = 0;
  scrollTop = 0;
  listeners: Record<string, Array<() => void>> = {};
  classList = { add: () => undefined, remove: () => undefined, contains: () => false };

  constructor(tag: string) {
    this.tagName = tag;
  }

  appendChild(node: StubNode): StubNode {
    this.children.push(node);
    return node;
  }

  append(...nodes: StubNode[]): void {
    this.children.push(...nodes);
  }

  setAttribute(name: string, value: string): void {
    this.attrs[name] = value;
  }

  addEventListener(event: string, handler: () => void): void {
    (this.listeners[event] ||= []).push(handler);
  }

  fire(event: string): void {
    for (const handler of this.listeners[event] || []) handler();
  }

  remove(): void {
    // noop
  }
}

beforeAll(() => {
  const g = globalThis as { document: { createElement: (tag: string) => StubNode } };
  g.document = { createElement: (tag: string) => new StubNode(tag) };
});

describe('规则编辑器行号滚动', () => {
  it('行号放在固定 gutter 的子层，滚动只移动子层而不移动裁剪边界', async () => {
    const { createRuleEditor } = await import('../src/ui/rule-editor');
    const container = new StubNode('div');
    const total = 40;
    createRuleEditor(container, {
      value: Array.from({ length: total }, (_, i) => `# line ${i + 1}`).join('\n')
    });

    const root = container.children[0];
    const gutter = root.children[0];
    const inner = gutter.children[0];
    expect(gutter.className).toBe('re-gutter');
    expect(inner.className).toBe('re-gutter-inner');
    expect(inner.innerHTML).toContain(`data-line="${total}"`);
    expect(gutter.style.transform).toBeUndefined();

    // scroller 内依次为 highlight / textarea / completion / tooltip
    const textarea = root.children[1].children[1];
    textarea.scrollTop = 154;
    textarea.fire('scroll');
    expect(inner.style.transform).toBe('translateY(-154px)');
    // 裁剪边界必须保持固定，否则底部行号会被一起上移的 overflow:hidden 边界裁掉
    expect(gutter.style.transform).toBeUndefined();
  });
});

describe('规则界面样式', () => {
  it('侧栏规则路径可换行，行号内层与裁剪边界分离', async () => {
    const { consoleStyles, editorStyles } = await import('../src/ui/styles');
    expect(consoleStyles).toMatch(/\.sidebar \.foot code\{[^}]*word-break:break-all/);
    expect(editorStyles).toMatch(/\.re-gutter-inner\{[^}]*will-change:transform/);
    expect(editorStyles).not.toMatch(/\.re-gutter\{[^}]*padding:10px 0/);
  });

  it('窄视口折叠判断与 CSS 断点一致，且媒体查询用 !important 压过内联列宽', async () => {
    const { shouldCollapseSplitter, SPLITTER_COLLAPSE_VIEWPORT } = await import('../src/ui/console-app');
    const { consoleStyles } = await import('../src/ui/styles');
    expect(shouldCollapseSplitter(SPLITTER_COLLAPSE_VIEWPORT, 1200)).toBe(true);
    expect(shouldCollapseSplitter(SPLITTER_COLLAPSE_VIEWPORT + 1, 1200)).toBe(false);
    expect(shouldCollapseSplitter(1400, 699)).toBe(true);
    expect(shouldCollapseSplitter(1400, 900)).toBe(false);
    expect(consoleStyles).toContain(`@media (max-width:${SPLITTER_COLLAPSE_VIEWPORT}px)`);
    expect(consoleStyles).toMatch(/\.rules-layout\{grid-template-columns:1fr!important\}/);
    expect(consoleStyles).toMatch(/\.captures-layout\{grid-template-columns:1fr!important\}/);
  });
});
