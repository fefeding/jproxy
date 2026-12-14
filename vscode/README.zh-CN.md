# jProxy VS Code 扩展

[English](./README.md) | 中文

在 VS Code 内直接运行 jProxy 代理内核：规则编辑、抓包列表与代理启停都在编辑器中完成。

## 开发

```bash
cd vscode
npm install
npm run compile      # 生成 dist/extension.js + dist/webview.js
# 按 F5 启动扩展开发宿主；改代码后按 Cmd/Ctrl+R 刷新宿主
npm run type-check
npm run package      # 生成 .vsix
```

`esbuild.js` 把仓库根 `../src` 的 core 直接编译进扩展，Webview 固定为**单文件 IIFE + 内联 script**（不使用 ESM/动态 import），以兼容 VS Code 及其 fork 的 CSP 限制。

## 命令

- `jProxy: Start Proxy` / `Stop Proxy` / `Restart Proxy`
- `jProxy: Show Dashboard`：规则编辑 + 抓包表格
- `jProxy: Open Rules File`：在工作区 `.jproxy/rules.txt` 编辑规则
- `jProxy: Show CA Install Instructions`：HTTPS 抓包前信任根证书

系统代理需要自行设置到 `jproxy.proxyPort`（默认 9981），或使用 CLI `jproxy proxy 127.0.0.1:9981`。
