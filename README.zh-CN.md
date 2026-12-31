# jProxy

[English](./README.md) | 中文

基于规则的跨平台网络调试代理，架构参考 [pptx-parser](https://github.com/fefeding/pptx-parser) 的「核心库 + 消费端」组织方式，功能对标 [whistle](https://github.com/avwo/whistle)，并额外内置反向代理、SOCKS5 与 VS Code 插件形态。

核心用 TypeScript 编写，传输层基于 Node 内置 `http`/`https`/`tls`/`net`，证书签发用 `node-forge`，WebSocket 用 `ws`。

## 能力一览

| 能力 | 状态 | 说明 |
| --- | --- | --- |
| HTTP 正向代理 | 已实现 | 绝对 URL 请求、请求/响应头体改写 |
| HTTPS MITM | 已实现 | 本地 CA + 动态域名证书 + SNI，支持规则改写解密后的流量 |
| HTTP/2 上游与客户端 | 已实现 | `http2://`/`h2c://` 上游并复用 session；h2c 监听端口（`h2Port`）与 MITM ALPN `h2` |
| WebSocket | 已实现 | 升级隧道 + RFC6455 帧抓包；文本帧可通过 `ctx.meta.wsRewrite` 改写 |
| TCP / CONNECT 隧道 | 已实现 | 非 MITM 场景纯字节双向转发 |
| SOCKS5 | 已实现 | CONNECT 与 UDP ASSOCIATE，可选用户名/密码认证，接入规则与抓包 |
| 反向代理 | 已实现 | 路径路由、Host 改写、TLS 终结、校验过的 WS/WSS 透传、规则复用 |
| 规则改写操作符 | 已实现 | 22 个内置操作符，可插拔注册自定义操作符 |
| 抓包 / 管理界面 | 已实现 | Web 控制台：规则编辑、按命中规则分 TAB 与按导入包（文件名）分 TAB 的抓包列表、HAR / jProxy JSON 导入、抓包多维过滤、多格式导出、暂停、SSE 实时推送、系统代理与插件面板 |
| npm 模块 | 已实现 | ESM/CJS + `.d.ts` 多入口 |
| VS Code 插件 | 已实现 | 启停代理、抓包树、规则编辑、仪表盘、AI 分析注入与端口配置 |
| 管理 API / AI 接入 | 已实现 | 本地管理 API、聚合分析、脱敏导出、零依赖 MCP server 与 CLI 查询命令 |
| 健壮性 | 已实现 | 连接/响应超时、中断响应处理、上游代理 Basic 认证、IPv6 支持 |
| HTTP/2 Extended CONNECT (RFC8441) | 规划中 | h2c 与 ALPN h2 已实现，Extended CONNECT 尚未实现 |
| Weinre / Console / Composer 内置工具 | 规划中 | 可通过 `script://` 插件钩子扩展 |
| 任意 TCP 协议的规则级改写 | 规划中 | CONNECT 仍是纯隧道；SOCKS5 UDP 帧已覆盖 |

## 安装与 CLI

```bash
npm i -g @fefeding/jproxy   # 或在本仓库 npm run build 后使用 node bin/jproxy.js
jproxy --version
jproxy ca                     # 生成根证书；另支持 ca status / ca hint / ca install
jproxy start                  # 代理与控制台共用一个监听端口（默认 9981）
jproxy start --port 8888 --h2-port 8889 --no-mitm --daemon
jproxy proxy 127.0.0.1:9981   # 设置系统代理（0 关闭；macOS/Windows/GNOME/环境变量）
jproxy rule list              # 另支持 add/enable/disable/delete/edit
jproxy plugin init my-plugin  # 生成插件骨架；另支持 list/add/remove/path/doctor/reload
jproxy status
jproxy stop
jproxy captures --q api.example.com --limit 50   # 查看运行中实例的抓包摘要
jproxy analyze                                   # 聚合分析（默认脱敏，可直接交给 AI）
jproxy export --out ./traffic.har --redact        # 导出脱敏 HAR
jproxy mcp                                        # 以 stdio 启动 MCP server
```

打开控制台 <http://127.0.0.1:9981/> 可在线编辑规则、查看抓包。代理与控制台共用同一端口；管理端仅限本机访问，局域网访问管理路径返回 403。

如果 `9981` 已被其他进程占用，CLI 与编辑器扩展会按同一条确定性序列向后探测空闲端口（默认 `9981~10080`），并自动收敛到同一个新端口；启动日志、状态栏与 `jproxy status` 会显示实际端口，系统/浏览器代理请指向该端口。若目标端口上已有 jProxy 实例，则直接复用，不重复监听。

## npm 模块用法

```ts
import { startForwardProxy, startReverseProxy, startSocks5, RuleEngine } from '@fefeding/jproxy';

// 正向代理（端口 0 = 系统分配，便于测试）
const proxy = await startForwardProxy({
  port: 0,
  h2Port: 0, // 可选的 h2c 前导知识监听端口（0 = 系统分配）
  mitm: true, // MITM 同时协商 ALPN h2
  rules: `api.example.com  resHeaders://{"x-mock":"true"}  resBody://{"ok":true}`,
  onCapture: (ctx) => console.log(ctx.method, ctx.url, ctx.statusCode)
});
console.log(proxy.listeningPort);

// 反向代理：/api/* -> http://127.0.0.1:3000/v1/*
const reverse = await startReverseProxy({
  port: 8080,
  routes: [{ path: '/api', target: 'http://127.0.0.1:3000/v1' }]
});

// SOCKS5：CONNECT + UDP ASSOCIATE，共用规则引擎与抓包回调
const socks = await startSocks5({
  port: 1080,
  rules: 'example.com  resHeaders://{"x-mock":"true"}',
  onCapture: (ctx) => console.log(ctx.method, ctx.url)
});
```

独立使用规则引擎（不启动网络服务）：

```ts
const engine = new RuleEngine({ raw: 'example.com  resBody://hello' });
await engine.applyRequest(ctx); // ctx 由 createRequestContext 构造
await engine.applyResponse(ctx);
```

## 规则语法

与 whistle 一样：**匹配模式 + 一个或多个 `operator://value`**，支持 `#` 注释、`!` 禁用、`@group` 分组。目标地址也可以直接写裸地址或 URL（等价 `target://`），路径会沿用原请求路径。

````txt
# 精确域名 + 路径
api.example.com/v1/*  resHeaders://{"x-env":"test"}  resBody://{mockJson}

# 直接转发到上游（裸地址 / URL 均可）
test.example.com/jv/*  127.0.0.1:8080
other.example.com/*  http://127.0.0.1:8080  reqHeaders://x-forwarded-proto=https

# 通配符域名
*.example.com  proxy://127.0.0.1:8888

# 正则（匹配完整 URL）
/https?:\/\/test\.example\.com\/api\/\d+/i  statusCode://418

# 仅路径
/health-check  file://./fixtures/health.json

# 值块（{name} 引用）
```mockJson
{"ok":true,"from":"jproxy"}
```
````

| 操作符 | 作用 |
| --- | --- |
| `target` | 转发到上游目标；裸地址 `127.0.0.1:8080` 等价于 `target://127.0.0.1:8080` |
| `excludeFilter` | 命中指定模式时跳过整条规则（whistle 兼容） |
| `host` / `realIp` | 改写 Host / X-Forwarded-For |
| `proxy` | 转发到另一台上游代理（HTTP CONNECT 链） |
| `method` / `urlParams` | 改写方法与查询参数 |
| `reqHeaders` / `resHeaders` | 改写请求/响应头（JSON 或 `Key: value` 文本） |
| `resCookies` | 写入响应 `Set-Cookie`（支持 `{valueName}`） |
| `reqBody` / `resBody` | 替换请求/响应体 |
| `reqReplace` / `resReplace` | 正则替换，格式 `/regex/flags=replacement` |
| `statusCode` | 改写响应码 |
| `redirect` | 直接返回重定向；支持 `redirect://302 https://...` |
| `cache` / `disableCache` | 设置缓存头 |
| `delay` | 延迟响应（毫秒） |
| `file` | 用本地文件直接响应 |
| `log` | 写入抓包日志与控制台 |
| `script` | 调用插件注册的脚本钩子 |

控制台的规则页提供「简单配置 / 高级配置」两个 tab：简单配置用表单编辑常用字段（匹配模式、目标、头、状态码、响应体等），高级配置保留完整文本编辑；两者共享同一份规则与校验流程，切换不会丢失内容。

规则匹配优先级：`exact > wildcard > regexp > path > all`；同级按文件行号，低优先级先应用，因此更具体的规则可覆盖通用规则。

WebSocket 升级后的帧会记录在 `ctx.meta.wsFrames`（`{ direction, opcode, length, text? }`）。脚本钩子或插件可设置 `ctx.meta.wsRewrite = (direction, text) => rewrittenText` 改写文本帧；二进制帧与控制帧原样透传。

## 反向代理

`jproxy.config.json`（`~/.jproxy/config.json`）中：

```json
{
  "port": 9981,
  "mitm": true,
  "reverse": [
    { "path": "/api", "target": "http://127.0.0.1:3000/v1", "changeOrigin": true },
    { "path": "/ws", "target": "ws://127.0.0.1:3000" }
  ],
  "socksPort": 1080
}
```

反向代理同样走规则引擎，可用 `resBody://`、`resHeaders://` 等改写后端响应。

## 插件

CLI 与 VS Code 扩展启动时会加载插件，控制台「插件」页展示已加载插件、加载错误与安装/开发指引。

### 安装与启用

默认插件目录为 `~/.jproxy/plugins`（可用环境变量 `JPROXY_PLUGINS_DIR`、`config.json` 的 `pluginsDir`，或用 `JPROXY_HOME` 整体切换配置目录）。未显式配置 `plugins` 时自动扫描该目录下的 `.cjs` / `.js` / `.mjs` 文件与含 `package.json` 的插件目录；配置 `plugins: ["..."]` 后只加载列出的条目（文件/目录路径，或装在 `~/.jproxy/plugins/node_modules` 的 npm 包名）。

```bash
jproxy plugin path                         # 查看插件目录
jproxy plugin init my-plugin               # 生成 ~/.jproxy/plugins/my-plugin.cjs 骨架
jproxy plugin add ./my-plugin.cjs          # 显式登记到 config.json（不 add 也会被自动发现）
jproxy plugin add jproxy-plugin-foo --install   # 在插件目录执行 npm install 并登记
jproxy plugin list                         # 查看已加载插件与操作符
jproxy plugin doctor                       # 诊断加载错误
jproxy plugin reload                       # 热重载运行中的实例（也可在插件页点「重载插件」）
jproxy plugin remove my-plugin             # 从 config.json 移除
```

修改插件文件后执行 `jproxy plugin reload` 或重启即可生效。加载失败只记录错误、不影响代理启动。

### 开发插件

插件模块导出 `JProxyPlugin` 对象（也支持 `export default`、`exports.plugin`、导出数组，或导出 `(api) => void` 工厂函数）：

```js
// ~/.jproxy/plugins/my-plugin.cjs
module.exports = {
  name: 'my-plugin',
  version: '1.0.0',
  description: '示例插件',
  ui: { title: 'My plugin', viewType: 'tools' },
  operators: [{
    name: 'x-trace',
    onRequest(value, api) {
      api.ctx.reqHeaders['x-trace'] = api.resolve(value);
    },
    onResponse(value, api) {
      api.ctx.resHeaders['x-trace'] = api.resolve(value);
    }
  }],
  scripts: {
    myHook: (_name, ctx) => { ctx.meta.hooked = true; }
  }
};
```

规则里即可写 `example.com  x-trace://abc` 或 `script://myHook`。`.mjs` 插件可用 `export default { ... }`。操作符不能与内置操作符重名；`ui.viewType` 仅用于界面分组，不加载第三方前端资源（CSP 限制）。

作为 npm 模块嵌入宿主代码时，仍可直接调用 `registerPlugin()`；`loadPlugins()` / `reloadPlugins()` / `getPluginDescriptors()` 同样从 `@fefeding/jproxy` 导出。管理接口见 `API.md`（`/api/plugins`、`/api/plugins/status`、`/api/plugins/reload`）。

> 安全提示：插件是在代理进程内执行的 Node 代码，只加载自己信任的目录与包。

## VS Code 插件

`vscode/` 子目录与 pptx-parser 一致：**不依赖已发布的 npm 包**，而是通过 `esbuild.js` 的 alias 把仓库根 `../src/index.ts` 直接编译进 `dist/extension.js` 与 `dist/webview.js`。

```bash
cd vscode && npm install && npm run compile
# F5 启动扩展开发宿主；Cmd/Ctrl+R 刷新
npm run type-check && npm run package
```

Webview 采用**单文件 IIFE + 内联 script**，不使用 ESM / 动态 import，避免 VS Code 及 fork 的 CSP 兼容问题。

插件额外提供命令面板入口：**发送抓包分析到 AI 对话**（脱敏后用 `chat-bridge` 注入 CodeBuddy / Cursor / VS Code 等对话框）、**导出抓包为 HAR**（可选脱敏）、**复制 MCP 配置**。

## AI 与 MCP 接入

无需阅读源码即可让 AI 助手分析抓包：

1. 在 AI 工具的 `mcp.json` 中加入（示例见 [`mcp.json`](./mcp.json)，或在 VS Code 运行 `jProxy: 复制 MCP 配置`）：
   ```json
   { "mcpServers": { "jproxy": { "command": "npx", "args": ["-y", "@fefeding/jproxy", "mcp"] } } }
   ```
2. `jproxy mcp` 自动读取 `~/.jproxy/instance.json` 中的端口与本地令牌，通过 stdio 暴露 13 个工具（状态、抓包/详情、聚合分析、HAR 导出、规则读写/校验/测试、操作符、暂停/清空、CA）与 5 个资源（含内嵌 `jproxy://api-docs`）。
3. 所有面向 AI 的工具默认脱敏 Cookie、Authorization、token、newticket、uid 等敏感字段；`jproxy_rules_update` 与 `jproxy_clear_captures` 需显式 `confirm: true`。

完整管理 API 端点、鉴权、字段与脱敏策略见 [`API.md`](./API.md)。

## 开发

```bash
npm install
npm run type-check
npm run test:run     # vitest 覆盖规则/代理/MITM/HTTP2/WS 帧/SOCKS5 UDP/CLI/UI
npm run test:coverage # 覆盖率报告并启用阈值检查
npm run build        # Rollup 输出 dist/jproxy.{esm,cjs} + dist/console.js + dist/index.d.ts
```

目录说明见 [PROJECT_STRUCTURE.md](./PROJECT_STRUCTURE.md)。

## License

MIT
