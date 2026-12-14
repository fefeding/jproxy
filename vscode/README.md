# jProxy for VS Code

[English](./README.md) | [中文](./README.zh-CN.md)

Run the jProxy core inside VS Code: edit rules, inspect captures and start/stop the proxy without leaving the editor.

## Development

```bash
cd vscode
npm install
npm run compile      # generate dist/extension.js + dist/webview.js
# Press F5 to launch the Extension Development Host; Cmd/Ctrl+R to reload after changes
npm run type-check
npm run package      # generate a .vsix
```

`esbuild.js` compiles the repo root's `../src` core directly into the extension; it does not consume the published npm package. The webview is a **single-file IIFE with inline scripts** (no ESM or dynamic `import()`) for CSP compatibility with VS Code and its forks.

## Commands

- `jProxy: Start Proxy` / `Stop Proxy` / `Restart Proxy`
- `jProxy: Show Dashboard`: rule editor + capture table
- `jProxy: Open Rules File`: edit `.jproxy/rules.txt` in the workspace
- `jProxy: Show CA Install Instructions`: trust the root CA before HTTPS capture

Set the system proxy to `jproxy.proxyPort` (default `9981`), or run `jproxy proxy 127.0.0.1:9981` from the CLI.
