/**
 * 控制台页面：把浏览器端 bundle（dist/console.js）与样式内联进单文件 HTML。
 * bundle 由 rollup 从 src/ui/entry.ts 产出；VSCode webview 不走这里，而是用 esbuild
 * 直接打包同一个 UI 模块（见 vscode/esbuild.js）。
 * @module manage/console
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { consoleStyles, editorStyles } from '../ui/styles';
import { themeBootstrapScript } from '../ui/theme';
import { localeBootstrapScript } from '../ui/i18n';

let cachedBundle: string | undefined;

function locateBundle(): string | undefined {
  const here = import.meta.url ? path.dirname(fileURLToPath(import.meta.url)) : process.cwd();
  // 产物目录（dist/jproxy.esm.js 旁边）→ 源码运行（vitest / ts-node，src/manage → ../../dist）
  const candidates = [
    path.resolve(here, 'console.js'),
    path.resolve(here, '../console.js'),
    path.resolve(here, '../../dist/console.js'),
    path.resolve(process.cwd(), 'dist/console.js')
  ];
  for (const candidate of candidates) {
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      /* continue */
    }
  }
  return undefined;
}

function loadBundle(): string {
  if (cachedBundle !== undefined) return cachedBundle;
  const file = locateBundle();
  if (!file) {
    cachedBundle = '';
    return cachedBundle;
  }
  let source = fs.readFileSync(file, 'utf8');
  // 内联进 <script> 时必须防止 </script> 提前闭合
  if (source.includes('</script')) source = source.replace(/<\/script/gi, '<\\/script');
  source = source.replace(/<!--/g, '<\\!--');
  cachedBundle = source;
  return cachedBundle;
}

export function consoleHtml(): string {
  const bundle = loadBundle();
  const body = bundle
    ? `<div id="root"></div><script>${bundle}</script>`
    : `<div style="padding:40px;font:14px/1.7 sans-serif;color:#e6edf3;background:#0b0f17;min-height:100vh">
  <h1 style="margin:0 0 8px">jProxy Console / jProxy 控制台</h1>
  <p>Console bundle missing / 缺少 <code>dist/console.js</code>. Run / 请执行：</p>
  <pre style="background:#111725;padding:12px 16px;border-radius:8px">npm run build</pre>
  <p>APIs are available / API 仍然可用：<code>/api/status</code>、<code>/api/rules</code>、<code>/api/captures</code>.</p>
</div>`;
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>jProxy</title>
<script>${themeBootstrapScript()}</script>
<script>${localeBootstrapScript()}</script>
<style>${consoleStyles}${editorStyles}</style>
</head>
<body>
${body}
</body>
</html>`;
}
