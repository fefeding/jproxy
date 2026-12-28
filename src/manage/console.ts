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

/** 与控制台左上角品牌图标一致的 SVG favicon */
export const FAVICON_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">' +
  '<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">' +
  '<stop offset="0" stop-color="#3b82f6"/><stop offset="1" stop-color="#8b5cf6"/>' +
  '</linearGradient></defs>' +
  '<rect width="32" height="32" rx="8" fill="url(#g)"/>' +
  '<text x="16" y="22.5" text-anchor="middle" font-family="Arial,sans-serif" font-size="18" font-weight="800" fill="#fff">J</text>' +
  '</svg>';

const FAVICON_URL = `data:image/svg+xml,${encodeURIComponent(FAVICON_SVG)}`;

/** VS Code 扩展打包时由 esbuild 注入 dist/console.js，避免 CJS 下 import.meta 为空导致找不到 bundle */
declare const __JPROXY_CONSOLE_BUNDLE__: string | undefined;

let cachedBundle: string | undefined;

function injectedBundle(): string | undefined {
  try {
    return typeof __JPROXY_CONSOLE_BUNDLE__ === 'string' && __JPROXY_CONSOLE_BUNDLE__
      ? __JPROXY_CONSOLE_BUNDLE__
      : undefined;
  } catch {
    return undefined;
  }
}

function locateBundle(): string | undefined {
  const here = import.meta.url ? path.dirname(fileURLToPath(import.meta.url)) : process.cwd();
  // 产物目录（dist/jproxy.esm.js 旁边）→ 源码运行（vitest / ts-node，src/manage → ../../dist）
  const candidates = [
    path.resolve(here, 'console.js'),
    path.resolve(here, '../console.js'),
    path.resolve(here, '../../dist/console.js'),
    path.resolve(process.cwd(), 'dist/console.js'),
    path.resolve(process.cwd(), '../dist/console.js')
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

function escapeInline(source: string): string {
  // 内联进 <script> 时必须防止 </script> 提前闭合
  return source.replace(/<\/script/gi, '<\\/script').replace(/<!--/g, '<\\!--');
}

function loadBundle(): string {
  if (cachedBundle !== undefined) return cachedBundle;
  const injected = injectedBundle();
  if (injected) {
    cachedBundle = escapeInline(injected);
    return cachedBundle;
  }
  const file = locateBundle();
  if (!file) {
    cachedBundle = '';
    return cachedBundle;
  }
  cachedBundle = escapeInline(fs.readFileSync(file, 'utf8'));
  return cachedBundle;
}

export function consoleHtml(manageToken = ''): string {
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
${manageToken ? `<meta name="jproxy-token" content="${manageToken.replace(/[^A-Za-z0-9_-]/g, '')}">` : ''}
<link rel="icon" type="image/svg+xml" href="${FAVICON_URL}">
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
