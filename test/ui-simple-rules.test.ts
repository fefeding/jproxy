import { beforeAll, describe, expect, it } from 'vitest';

/** 极简 DOM stub：只覆盖 createSimpleRuleEditor 用到的节点操作，不引入 jsdom。 */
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
  title = '';
  value = '';
  checked = false;
  placeholder = '';
  spellcheck = false;
  type = '';
  children: StubNode[] = [];
  attrs: Record<string, string> = {};
  style: Record<string, string> = {};
  scrollLeft = 0;
  scrollTop = 0;
  listeners: Record<string, Array<() => void>> = {};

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
    const evt = { stopPropagation: () => undefined };
    for (const handler of this.listeners[event] || []) (handler as (e: unknown) => void)(evt);
  }

  /** 深度优先查找匹配 class 的后代节点 */
  find(className: string): StubNode[] {
    const found: StubNode[] = [];
    const walk = (node: StubNode) => {
      for (const child of node.children) {
        if (child.className.split(/\s+/).includes(className)) found.push(child);
        walk(child);
      }
    };
    walk(this);
    return found;
  }
}

beforeAll(() => {
  const g = globalThis as { document: { createElement: (tag: string) => StubNode } };
  g.document = { createElement: (tag: string) => new StubNode(tag) };
});

async function load() {
  return import('../src/ui/simple-rules');
}

describe('简单配置默认收起', () => {
  it('加载已有规则时默认全部收起，仅新增规则展开', async () => {
    const { createSimpleRuleEditor } = await load();
    const container = new StubNode('div');
    const editor = createSimpleRuleEditor(container);
    editor.setValue('a.example.com  statusCode://200\nb.example.com  statusCode://404');

    let rows = container.find('simple-row');
    expect(rows).toHaveLength(2);
    expect(rows.every((row) => row.className.includes('collapsed'))).toBe(true);
    // 折叠时摘要可见、展开箭头指向右侧
    expect(rows.every((row) => row.find('simple-summary').length === 1)).toBe(true);
    expect(rows.every((row) => row.find('simple-toggle')[0].textContent === '▸')).toBe(true);

    // 点击"新增"（class 恰为 btn sm，排除 btn sm danger 的删除按钮），新行应展开
    const add = container.find('btn').find((node) => node.className === 'btn sm')!;
    add.fire('click');
    rows = container.find('simple-row');
    expect(rows).toHaveLength(3);
    expect(rows[2].className.includes('collapsed')).toBe(false);

    editor.destroy();
  });

  it('展开的行在重新解析后按签名恢复展开，其余仍收起', async () => {
    const { createSimpleRuleEditor } = await load();
    const container = new StubNode('div');
    const editor = createSimpleRuleEditor(container);
    editor.setValue('a.example.com  statusCode://200\nb.example.com  statusCode://404');

    // 展开第一行（点击 simple-row-head）
    const firstHead = container.find('simple-row-head')[0];
    firstHead.fire('click');
    let rows = container.find('simple-row');
    expect(rows[0].className.includes('collapsed')).toBe(false);
    expect(rows[1].className.includes('collapsed')).toBe(true);

    // 用相同规则文本重新 setValue（模拟外部 reload），展开状态应保留
    editor.setValue('a.example.com  statusCode://200\nb.example.com  statusCode://404');
    rows = container.find('simple-row');
    expect(rows[0].className.includes('collapsed')).toBe(false);
    expect(rows[1].className.includes('collapsed')).toBe(true);

    editor.destroy();
  });
});
