# jProxy 项目结构

## 目录

```
src/
├── types.ts                 全局契约（RequestContext / Operator / 各类服务 Options）
├── index.ts                 npm 公共 API（Rollup 入口）
├── cli.ts                   CLI：start/stop/restart/status/ca/proxy/rule
│
├── core/
│   ├── constants.ts         端口、内置操作符名等常量
│   ├── util.ts              header 解析、{name} 值解析、代理地址归一
│   ├── config.ts            ~/.jproxy 配置与 PID 文件持久化
│   ├── instance.ts          多实例发现/PID/停止控制文件
│   ├── capture-store.ts     抓包环形缓冲 + 过滤/暂停/订阅 + JSON 序列化（body 截 64KB）
│   └── har.ts               HAR 导出（ Creator 版本与包版本同步）
│
├── rules/
│   ├── parser.ts            规则文本 → RuleSet；支持注释/禁用/分组/```值块
│   ├── matcher.ts           exact > wildcard > regexp > path > all 匹配
│   ├── operators.ts         22 个内置操作符 + script 钩子注册表
│   ├── engine.ts            RuleEngine：解析结果 → 分阶段执行操作符
│   ├── reference.ts         操作符中英文速查表
│   ├── validate.ts          编辑器实时校验（语法/引用/值块）
│   └── index.ts             规则子系统 barrel
│
├── plugin/index.ts          插件全局注册表、元数据与批量注入 RuleEngine
├── plugin/loader.ts         文件/npm 插件发现、加载、错误隔离、脚手架与热重载
│
├── cert/ca.ts               node-forge 生成根 CA、按域名签发叶子证书并缓存 SecureContext
│
├── proxy/
│   ├── context.ts           构造/收尾 RequestContext
│   ├── upstream.ts          直连 / 上游代理认证 / http2+h2c 上游（session 池）/ 超时与中断
│   ├── forward.ts           HTTP 正向代理、CONNECT、MITM、h2c 监听、WS 帧抓包与改写
│   ├── ws-frame.ts          RFC6455 帧编解码、101 校验、帧改写钩子
│   ├── reverse.ts           反向代理：路径路由、Host 改写、TLS、WS 帧校验与透传
│   ├── socks5.ts            SOCKS5 CONNECT/UDP ASSOCIATE、认证、规则与抓包
│   └── index.ts             代理子系统 barrel
│
├── ui/                      控制台：console-app / 规则编辑 / 过滤与导出 / i18n / 主题
│
└── manage/server.ts         管理 HTTP 服务 + 控制台（规则/抓包/插件/暂停/SSE API）

vscode/                      VS Code 插件（esbuild alias 直接内联 ../src，不依赖 npm 包）
├── esbuild.js               extension(cjs,node16) + webview(iife,es2020) 双产物
├── src/extension.ts         命令、状态栏、抓包 TreeView、webview 消息桥
├── src/protocol.ts          宿主 ↔ webview 消息类型
└── src/webview/main.ts      规则编辑 + 抓包表格（单文件 IIFE）

test/                        vitest：规则全能力、HTTP/HTTP2 代理、MITM、反向代理、WS 帧、SOCKS5 UDP、CLI、UI、健壮性
bin/jproxy.js                CLI 启动器（ESM，调用 dist/jproxy.esm.js 的 runCLI）
rollup.config.mjs            ESM + CJS + .d.ts 多产物
```

## 请求数据流

```
客户端
  │  HTTP(absolute-form) / CONNECT / WS Upgrade
  ▼
ForwardProxy 或 ReverseProxy
  │  createRequestContext() → RequestContext
  ▼
RuleEngine.applyRequest()
  │  命中规则按优先级从低到高应用；可产生 shortCircuit（redirect/file）
  ▼
upstream.requestUpstream()
  │  直连 / 上游代理 CONNECT / http2；CONNECT 隧道则直接 pipe
  ▼
RuleEngine.applyResponse()
  │  resHeaders / resBody / statusCode / delay / replace …（可覆盖 shortCircuit）
  ▼
writeClientResponse() → onCapture(ctx) → CaptureStore / TreeView / 控制台
```

HTTPS MITM：`CONNECT` 后回复 `200 Connection Established`，把客户端 socket 交给 `tls.Server`；`SNICallback` 用 `CertificateManager` 按域名签发证书；解密后的流量再交给内部 `http.Server` 解析，复用同一套 `handleHttp`。关闭 MITM 时 CONNECT 退化为纯字节隧道。

## 扩展点

1. **自定义操作符**：`registerPlugin({ name, operators: [...] })` 或 `engine.registerOperator()`；`Operator` 有 `onRequest` / `onResponse` 两个钩子，通过 `OperatorApi` 读写 `ctx` 与值表，无需触碰 socket。
2. **脚本钩子**：规则 `script://name` 调用 `registerScriptHandler(name, handler)` 或插件的 `scripts` 映射。
3. **传输层复用**：`RuleEngine` 与传输解耦，正向代理、反向代理、VS Code 插件各自独立创建实例。
4. **反向代理路由**：`ReverseRoute.target` 支持 `http://` / `https://` / `http2://` / `ws://` / `wss://`。

## 约定

- 源码为 TypeScript（ES2020），模块内部 import **不带 `.ts` 后缀**，由 Rollup/esbuild 解析。
- 与 UI 无关的公共逻辑放在 `src/`，VS Code 只消费公共 API；`vscode/` 不发布到 npm。
- 修改代理行为时优先改 `RequestContext` 与操作符，而不是在传输层写特例。
- Webview 产物必须是单文件 IIFE 且内联 `<script nonce>`；禁止 `type=module` / 动态 `import()`（VS Code fork 的 CSP 会导致白屏）。
- 证书序列号不要补前导零：forge 会生成非法 DER，OpenSSL 报 `illegal padding`。
- 在 `data` 事件里用 `unshift()` 回退字节不可靠；SOCKS5 握手改用 `WeakMap<Socket, Buffer>` 保存未消费字节。

## 已知边界

- HTTP/2 支持 h2c 前导知识与 MITM ALPN `h2`，但 Extended CONNECT（RFC8441）尚未实现。
- h2c 需要独立的 `h2Port` 监听：前导知识 preface 无法与 HTTP/1.1/CONNECT 共用同一 listener；`http2://` / `h2c://` 上游会复用 session。
- 非 MITM 的 TCP CONNECT 仍仅做隧道，不执行规则改写（whistle 同样需要 MITM 才能改 HTTPS）；SOCKS5 UDP 帧可走规则与抓包。
- WS 文本帧可通过 `ctx.meta.wsRewrite` 改写，二进制/控制帧原样透传；抓包在隧道关闭时上报。
- Weinre / Console / Composer 等内置工具未移植，可用 `script://` 插件钩子扩展。
- 插件面板按 `ui.viewType` 展示元数据与加载/安装指引，尚未加载第三方脚本资产（webview CSP 限制）。
- JSON/CSV/cURL 导出基于控制台当前已加载的抓包，HAR 由服务端导出。
