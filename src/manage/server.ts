/**
 * 管理服务器：规则/值读写、抓包查询、插件列表与内置控制台。
 * 与代理端口分离，CLI 默认监听 8900，VSCode 插件可以直接在进程内复用。
 * @module manage/server
 */

import http from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ProxyHandle } from '../types';
import type { RuleEngine } from '../rules/engine';
import type { CaptureStore } from '../core/capture-store';
import { getPlugins } from '../plugin/index';
import { PRODUCT_NAME } from '../core/constants';

export interface ManageServerOptions {
  port: number;
  host?: string;
  engine: RuleEngine;
  captures: CaptureStore;
  onRulesChanged?: (raw: string, values: Record<string, string>) => void | Promise<void>;
  getStatus?: () => Record<string, unknown>;
}

function sendJson(res: ServerResponse, status: number, data: unknown): void {
  const body = Buffer.from(JSON.stringify(data), 'utf8');
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(body.length),
    'access-control-allow-origin': '*',
    'access-control-allow-headers': 'content-type',
    'access-control-allow-methods': 'GET,PUT,DELETE,OPTIONS'
  });
  res.end(body);
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8');
}

/** 内置控制台：规则编辑、实时抓包、状态。纯原生 JS，无前端构建依赖。 */
export function dashboardHtml(): string {
  return `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${PRODUCT_NAME} console</title>
<style>
body{margin:0;font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;color:#1f2328;background:#f6f8fa}
header{padding:14px 20px;background:#24292f;color:#fff;display:flex;align-items:center;gap:16px}
header b{font-size:18px}header span{opacity:.7;font-size:12px}
nav{display:flex;gap:4px;padding:10px 20px;background:#fff;border-bottom:1px solid #d0d7de}
nav button{border:1px solid #d0d7de;background:#fff;border-radius:6px;padding:6px 14px;cursor:pointer}
nav button.active{background:#0969da;color:#fff;border-color:#0969da}
main{padding:20px;max-width:1200px;margin:0 auto}
textarea{width:100%;min-height:420px;font:13px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace;padding:12px;border:1px solid #d0d7de;border-radius:6px;box-sizing:border-box}
button.primary{background:#0969da;color:#fff;border:1px solid #0969da;border-radius:6px;padding:7px 16px;cursor:pointer}
table{width:100%;border-collapse:collapse;background:#fff}th,td{border:1px solid #d0d7de;padding:6px 8px;text-align:left;vertical-align:top}
th{background:#f6f8fa}td.method{white-space:nowrap;color:#0969da}td.body{max-width:320px;max-height:90px;overflow:auto;font:12px ui-monospace,monospace}
.hidden{display:none}.hint{color:#57606a;font-size:12px;margin:8px 0}
</style></head><body>
<header><b>${PRODUCT_NAME}</b><span>rule-driven network debugger</span><span id="status"></span></header>
<nav><button data-tab="rules" class="active">规则</button><button data-tab="captures">抓包</button><button data-tab="plugins">插件</button></nav>
<main>
<section id="tab-rules"><p class="hint">语法：<code>example.com  resBody://{"ok":true}  statusCode://200</code>；值引用用 <code>{name}</code>，在下方 values.json 定义。</p>
<textarea id="rules"></textarea><p class="hint">values.json</p><textarea id="values" style="min-height:120px"></textarea>
<p><button class="primary" id="save">保存规则</button> <span id="saved"></span></p></section>
<section id="tab-captures" class="hidden"><p><button id="refresh">刷新</button> <button id="clear">清空</button></p>
<table><thead><tr><th>时间</th><th>方法</th><th>URL</th><th>状态</th><th>命中规则</th><th>耗时</th></tr></thead><tbody id="rows"></tbody></table></section>
<section id="tab-plugins" class="hidden"><pre id="plugins"></pre></section>
</main>
<script>
const $=s=>document.querySelector(s);
let tab='rules';
document.querySelectorAll('nav button').forEach(b=>b.onclick=()=>{tab=b.dataset.tab;document.querySelectorAll('nav button').forEach(x=>x.classList.toggle('active',x===b));['rules','captures','plugins'].forEach(t=>$('#tab-'+t).classList.toggle('hidden',t!==tab));if(tab==='captures')loadCaptures();if(tab==='plugins')loadPlugins();});
async function loadRules(){const r=await(await fetch('/api/rules')).json();$('#rules').value=r.raw;$('#values').value=JSON.stringify(r.values,null,2);}
$('#save').onclick=async()=>{let values={};try{values=JSON.parse($('#values').value||'{}')}catch(e){$('#saved').textContent='values.json 不是合法 JSON';return;}const r=await fetch('/api/rules',{method:'PUT',headers:{'content-type':'application/json'},body:JSON.stringify({raw:$('#rules').value,values})});$('#saved').textContent=r.ok?'已保存':'保存失败';};
async function loadCaptures(){const list=await(await fetch('/api/captures?limit=100')).json();$('#rows').innerHTML=list.map(c=>'<tr><td>'+escapeHtml(new Date(c.startedAt).toLocaleTimeString())+'</td><td class="method">'+escapeHtml(c.method||'')+'</td><td>'+escapeHtml(c.url||'')+'</td><td>'+escapeHtml(String(c.statusCode||''))+'</td><td>'+escapeHtml((c.matchedRules||[]).join(', '))+'</td><td>'+escapeHtml(String(c.timing&&c.timing.duration||0))+'ms</td></tr>').join('');}
function escapeHtml(s){return String(s).replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));}
$('#refresh').onclick=loadCaptures;$('#clear').onclick=async()=>{await fetch('/api/captures',{method:'DELETE'});loadCaptures();};
async function loadPlugins(){$('#plugins').textContent=JSON.stringify(await(await fetch('/api/plugins')).json(),null,2);}
async function loadStatus(){$('#status').textContent='captures: '+(await(await fetch('/api/status')).json()).captures;}
loadRules();loadStatus();setInterval(()=>{if(tab==='captures')loadCaptures();if(tab==='plugins')loadPlugins();loadStatus();},3000);
</script></body></html>`;
}

export class ManageServer implements ProxyHandle {
  private readonly options: ManageServerOptions;
  private readonly server: http.Server;
  private port = 0;

  constructor(options: ManageServerOptions) {
    this.options = options;
    this.server = http.createServer((req, res) => void this.handle(req, res));
  }

  async listen(): Promise<this> {
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(this.options.port, this.options.host || '127.0.0.1', resolve);
    });
    const address = this.server.address();
    this.port = typeof address === 'object' && address ? address.port : this.options.port;
    return this;
  }

  get listeningPort(): number {
    return this.port;
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    try {
      if (req.method === 'OPTIONS') return sendJson(res, 204, {});
      if (url.pathname === '/' || url.pathname === '/index.html') {
        const body = Buffer.from(dashboardHtml(), 'utf8');
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-length': String(body.length) });
        res.end(body);
        return;
      }
      if (url.pathname === '/api/status') {
        return sendJson(res, 200, {
          product: PRODUCT_NAME,
          captures: this.options.captures.size,
          ...(this.options.getStatus?.() || {})
        });
      }
      if (url.pathname === '/api/rules' && req.method === 'GET') {
        const set = this.options.engine.getRuleSet();
        return sendJson(res, 200, { raw: set.raw, values: set.values });
      }
      if (url.pathname === '/api/rules' && req.method === 'PUT') {
        const body = JSON.parse(await readBody(req)) as { raw?: string; values?: Record<string, string> };
        if (typeof body.raw !== 'string') return sendJson(res, 400, { message: 'raw must be a string' });
        this.options.engine.setRules(body.raw, body.values);
        await this.options.onRulesChanged?.(body.raw, body.values || {});
        return sendJson(res, 200, { ok: true });
      }
      if (url.pathname === '/api/captures' && req.method === 'GET') {
        const limit = Math.min(500, Math.max(1, Number(url.searchParams.get('limit')) || 100));
        return sendJson(res, 200, this.options.captures.listJson(limit));
      }
      if (url.pathname === '/api/captures' && req.method === 'DELETE') {
        this.options.captures.clear();
        return sendJson(res, 200, { ok: true });
      }
      if (url.pathname === '/api/plugins') {
        return sendJson(
          res,
          200,
          getPlugins().map((plugin) => ({ name: plugin.name, version: plugin.version, ui: plugin.ui }))
        );
      }
      sendJson(res, 404, { message: 'not found' });
    } catch (err) {
      sendJson(res, 400, { message: (err as Error).message });
    }
  }

  async close(): Promise<void> {
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }
}
