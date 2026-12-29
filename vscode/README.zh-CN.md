# jProxy VS Code 扩展

[English](./README.md) | 中文

jProxy 是内置在编辑器中的本地网络调试工具。无需离开 VS Code，即可抓取 HTTP、HTTPS 与 WebSocket 流量，改写请求/响应并模拟接口数据。

![jProxy 控制台](https://raw.githubusercontent.com/fefeding/jproxy/main/vscode/media/dashboard.png)

无需单独安装 jProxy。代理、控制台和规则引擎都随扩展一起运行。

## 安装

- 打开扩展视图（`Cmd/Ctrl+Shift+X`），搜索 **jProxy**，安装 `fefeding.vscode-jproxy`。
- 也可以从 [GitHub Releases](https://github.com/fefeding/jproxy/releases) 下载 `.vsix` 安装：

```bash
code --install-extension vscode-jproxy-<version>.vsix
```

需要 VS Code 1.75+ 或兼容的编辑器。

## 快速开始

1. 打开命令面板（`Cmd/Ctrl+Shift+P`），运行 **jProxy: 启动代理**。
2. 将浏览器或系统代理的 HTTP 与 HTTPS 都设置为 `http://127.0.0.1:9981`。
3. 按平时一样访问网页，请求会出现在 jProxy 控制台的抓包列表中。
4. 运行 **jProxy: 打开控制台**（或点击状态栏的 jProxy 图标），查看抓包、编辑规则并确认校验结果。
5. 若要查看解密后的 HTTPS 内容，先运行 **jProxy: 查看 CA 安装说明**，信任根证书后重启代理。

状态栏图标会显示代理是否正在运行，点击即可打开控制台。

## 能做什么

- 在一个界面查看请求地址、请求头、请求体与响应内容。
- 按精确域名、通配符、路径或正则表达式匹配流量。
- 改写响应头和响应体，或使用本地数据模拟接口返回。
- 编辑规则时即时校验，保存后自动生效。
- 在控制台的 **Docs** 标签页查看完整操作符参考。
- 在控制台顶部切换 English / 中文以及明暗主题。

## 命令

| 命令 | 说明 |
| --- | --- |
| `jProxy: 启动代理` | 启动本地代理与控制台 |
| `jProxy: 停止代理` | 停止正在运行的代理 |
| `jProxy: 重启代理` | 停止并重新启动，同时重新加载当前规则 |
| `jProxy: 打开控制台` | 打开规则编辑器与抓包表格 |
| `jProxy: 打开规则文件` | 编辑工作区中的 `.jproxy/rules.txt` |
| `jProxy: 查看 CA 安装说明` | 生成本地根证书并显示信任方法 |
| `jProxy: 发送抓包分析到 AI 对话` | 生成脱敏的抓包分析摘要并注入当前编辑器的 AI 对话框 |
| `jProxy: 导出抓包为 HAR` | 选择脱敏或完整导出 HAR 并保存到本地 |
| `jProxy: 复制 MCP 配置` | 复制 `mcp.json` 配置，供 AI 助手直接调用 jProxy 工具 |

## 设置

| 设置 | 默认值 | 说明 |
| --- | --- | --- |
| `jproxy.proxyPort` | `9981` | 正向代理与浏览器控制台共用端口 |
| `jproxy.mitm` | `true` | 使用 jProxy 根证书解密 HTTPS 流量 |
| `jproxy.rulesFile` | 空 | 自定义规则文件路径；为空时使用工作区 `.jproxy/rules.txt`，未打开文件夹时使用 `~/.jproxy/rules.txt` |

如果 `9981` 端口已被其他进程占用，插件会按与 CLI 相同的确定性序列自动向后寻找空闲端口（默认 `9981~10080`），多个编码工具窗口与 CLI 会收敛到同一个端口；此时状态栏会显示实际端口，请将系统/浏览器代理指向该端口。也可直接修改 `jproxy.proxyPort` 指定固定端口。

## 规则

规则每行一个匹配：

```text
匹配模式  操作符://值  操作符://值
```

示例：

```text
# 为某个域名添加响应头
api.example.com  resHeaders://{"x-mock":"true"}

# 为通配符路径返回模拟 JSON
api.example.com/api/*  resBody://{"ok":true}
```

用 `#` 表示注释，用 `!` 禁用规则，用 `@name` 分组，用 `/regexp/flags` 表示正则模式。控制台的 **Operators** 和 **Values** 标签页提供完整语法和辅助说明。

## HTTPS 与根证书

只有信任 jProxy 的本地根证书后，才能看到解密后的 HTTPS 请求与响应内容。

1. 运行 **jProxy: 查看 CA 安装说明**。
2. 按 **jProxy CA** 输出面板中的提示完成信任。
3. 重启代理，并刷新此前已经打开的网页。

证书生成在本地 `~/.jproxy/ca` 目录。如果只需要抓取明文 HTTP，可将 `jproxy.mitm` 设为 `false`。

## 常见问题

- **没有抓到请求：** 确认代理已启动，且系统/浏览器代理指向 `127.0.0.1:9981`。
- **HTTPS 提示证书错误：** 信任 jProxy 根证书后重启浏览器。
- **端口被占用：** 默认会自动改用后续空闲端口（状态栏可见），把系统代理改为该端口即可；需要固定端口时修改 `jproxy.proxyPort`。
- **规则没有生效：** 保存规则文件；控制台会在保存前显示校验问题。

## AI 助手接入

- 运行 **jProxy: 发送抓包分析到 AI 对话**，即可把脱敏后的域名分布、重复请求、慢请求、规则命中与安全提示直接送入 CodeBuddy / Cursor / VS Code 等 AI 对话框。
- 运行 **jProxy: 复制 MCP 配置**，把配置粘贴到 AI 工具的 `mcp.json`；随后 AI 可直接调用 `jproxy_status`、`jproxy_analyze`、`jproxy_capture_detail`、`jproxy_export_har`、`jproxy_rules_*` 等工具，无需访问插件源码。详见仓库根目录 `API.md`。

## 隐私

流量由扩展在本地处理。抓包记录只保留在当前编辑器会话中，根证书文件也只保存在本机。面向 AI 的分析与导出默认脱敏 Cookie、Token、newticket 等敏感字段。
