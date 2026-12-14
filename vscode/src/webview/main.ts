import type { HostMessage, WebviewMessage } from '../protocol';

declare function acquireVsCodeApi(): {
  postMessage(message: WebviewMessage): void;
  onDidReceiveMessage(callback: (message: HostMessage) => void): void;
};

const api = acquireVsCodeApi();

function el(id: string): HTMLElement {
  const node = document.getElementById(id);
  if (!node) throw new Error(`missing element #${id}`);
  return node;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char] || char
  );
}

function send(message: WebviewMessage): void {
  api.postMessage(message);
}

el('start').addEventListener('click', () => send({ type: 'start' }));
el('stop').addEventListener('click', () => send({ type: 'stop' }));
el('refresh').addEventListener('click', () => send({ type: 'refresh' }));
el('clear').addEventListener('click', () => send({ type: 'clearCaptures' }));
el('save').addEventListener('click', () => {
  send({ type: 'saveRules', raw: (el('rules') as HTMLTextAreaElement).value });
  el('saved').textContent = '已提交保存';
});

function showTab(name: 'rules' | 'captures'): void {
  el('view-rules').classList.toggle('hidden', name !== 'rules');
  el('view-captures').classList.toggle('hidden', name !== 'captures');
}
el('tab-rules').addEventListener('click', () => showTab('rules'));
el('tab-captures').addEventListener('click', () => showTab('captures'));

api.onDidReceiveMessage((message) => {
  if (message.type === 'state') {
    el('state').textContent = message.running
      ? `jProxy 运行中 · 端口 ${message.port}`
      : 'jProxy 未启动';
    el('rules-path').textContent = message.rulesFile;
    const area = el('rules') as HTMLTextAreaElement;
    if (area.value !== message.rules && document.activeElement !== area) area.value = message.rules;
  } else if (message.type === 'captures') {
    el('rows').innerHTML = message.items
      .map(
        (item) =>
          `<tr><td>${escapeHtml(item.method)}</td><td>${escapeHtml(item.url)}</td>` +
          `<td>${escapeHtml(String(item.statusCode))}</td><td>${escapeHtml(String(item.timing?.duration ?? 0))}ms</td></tr>`
      )
      .join('');
  } else if (message.type === 'notice') {
    el('notice').textContent = message.message;
  }
});
