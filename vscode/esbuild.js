// 把扩展宿主与 Webview 两个产物都从仓库上层 ../src 直接编译进扩展包。
// 浏览器控制台页面由根项目 npm run build 产出的 dist/console.js 注入到扩展宿主；
// 生产打包前必须先构建根项目（见 package.json 的 vscode:prepublish），否则市场包打开浏览器控制台会提示缺少 bundle。
// Webview 保持单文件 IIFE + 内联 <script>，避免 VSCode 派宿主对 type=module / 动态 import 的 CSP 兼容问题。
const esbuild = require('esbuild');
const path = require('path');
const fs = require('fs');

const ROOT = path.resolve(__dirname, '..');
const watch = process.argv.includes('--watch');
const production = process.argv.includes('--production');
const consoleBundlePath = path.resolve(ROOT, 'dist/console.js');

const alias = {
  '@jproxy/core': path.resolve(ROOT, 'src/index.ts'),
  '@jproxy/core/ui/console-app': path.resolve(ROOT, 'src/ui/console-app.ts'),
  '@jproxy/core/ui/i18n': path.resolve(ROOT, 'src/ui/i18n.ts'),
  '@jproxy/core/ui/theme': path.resolve(ROOT, 'src/ui/theme.ts'),
  '@jproxy/core/ui/styles': path.resolve(ROOT, 'src/ui/styles.ts')
};

const base = {
  bundle: true,
  sourcemap: !production,
  minify: production,
  logLevel: 'info',
  legalComments: 'none',
  alias,
  nodePaths: [path.join(__dirname, 'node_modules'), path.join(ROOT, 'node_modules')]
};

function readConsoleBundle() {
  return fs.existsSync(consoleBundlePath) ? fs.readFileSync(consoleBundlePath, 'utf8') : '';
}

async function main() {
  let consoleBundle = readConsoleBundle();
  if (!consoleBundle) {
    const message = '[esbuild] dist/console.js 缺失或为空，请先运行 npm run build（根项目）再打包扩展';
    if (production) throw new Error(message);
    console.warn(`${message}；浏览器控制台页面将不可用`);
  }

  const makeExtContext = () => esbuild.context({
    ...base,
    define: { __JPROXY_CONSOLE_BUNDLE__: JSON.stringify(consoleBundle), 'import.meta.url': '""' },
    entryPoints: [path.join(__dirname, 'src/extension.ts')],
    outfile: path.join(__dirname, 'dist/extension.js'),
    external: ['vscode'],
    format: 'cjs',
    platform: 'node',
    target: 'node16'
  });
  let ext = await makeExtContext();
  const web = await esbuild.context({
    ...base,
    entryPoints: [path.join(__dirname, 'src/webview/main.ts')],
    outfile: path.join(__dirname, 'dist/webview.js'),
    format: 'iife',
    platform: 'browser',
    target: 'es2020'
  });
  if (watch) {
    await Promise.all([ext.watch(), web.watch()]);
    // 根项目 npm run build 会重建 dist/console.js；watch 模式下须重新注入，否则扩展内浏览器页面仍是旧 bundle。
    const distDir = path.dirname(consoleBundlePath);
    let debounce;
    let retryTimer;
    let dirWatcher;
    let bundleRefresh = Promise.resolve();
    const refreshBundle = () => {
      clearTimeout(debounce);
      debounce = setTimeout(() => {
        bundleRefresh = bundleRefresh.then(async () => {
          const next = readConsoleBundle();
          if (next === consoleBundle) return;
          consoleBundle = next;
          const previous = ext;
          ext = await makeExtContext();
          await ext.watch();
          await previous.dispose();
          console.log('[esbuild] dist/console.js 已更新，重新注入控制台页面');
        }).catch((err) => console.error('[esbuild] console bundle refresh failed:', err));
      }, 200);
    };
    // rollup 构建前会先删除 dist 目录，watcher 失效时自动重新挂载。
    const armWatcher = () => {
      clearTimeout(retryTimer);
      try {
        dirWatcher = fs.watch(distDir, () => {
          if (!fs.existsSync(distDir)) {
            dirWatcher.close();
            retryTimer = setTimeout(armWatcher, 300);
            return;
          }
          refreshBundle();
        });
      } catch {
        retryTimer = setTimeout(armWatcher, 300);
      }
    };
    armWatcher();
    console.log('[esbuild] watching… 按 F5 启动扩展开发宿主；改代码后在宿主窗口按 Cmd/Ctrl+R 刷新。');
    console.log('[esbuild] ready');
    return;
  }
  await Promise.all([ext.rebuild(), web.rebuild()]);
  await ext.dispose();
  await web.dispose();
  if (!fs.existsSync(path.join(__dirname, 'dist'))) fs.mkdirSync(path.join(__dirname, 'dist'));
  console.log('[esbuild] build complete.');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
