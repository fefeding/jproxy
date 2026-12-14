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
│   └── capture-store.ts     抓包环形缓冲 + JSON 序列化（body 截 64KB）
│
├── rules/
│   ├── parser.ts            规则文本 → RuleSet；支持注释/禁用/分组/```值块
│   ├── matcher.ts           exact > wildcard > regexp > path > all 匹配
│   ├── operators.ts         19 个内置操作符 + script 钩子注册表
│   ├── engine.ts            RuleEngine：解析结果 → 分阶段执行操作符
│   └── index.ts             规则子系统 barrel
│
├── plugin/index.ts          插件全局注册表，批量注入 RuleEngine
│
├── cert/ca.ts               node-forge 生成根 CA、按域名签发叶子证书并缓存 SecureContext
│
├── proxy/
│   ├── context.ts           构造/收尾 RequestContext
│   ├── upstream.ts          直连 / 经上游代理 / http2 上游；响应写回
│   ├── forward.ts           HTTP 正向代理、CONNECT、MITM、WS 升级、纯 TCP 隧道
│   ├── reverse.ts           反向代理：路径路由、Host 改写、TLS、WS
│   ├── socks5.ts            SOCKS5 CONNECT（含可选用户名/密码）
│   └── index.ts             代理子系统 barrel
│
└── manage/server.ts         管理 HTTP 服务 + 内置控制台（规则/抓包/插件 API）

vscode/                      VS Code 插件（esbuild alias 直接内联 ../src，不依赖 npm 包）
├── esbuild.js               extension(cjs,node16) + webview(iife,es2020) 双产物
├── src/extension.ts         命令、状态栏、抓包 TreeView、webview 消息桥
├── src/protocol.ts          宿主 ↔ webview 消息类型
└── src/webview/main.ts      规则编辑 + 抓包表格（单文件 IIFE）

test/                        vitest：规则解析/匹配/操作符、HTTP 代理、MITM、反向代理、WS、SOCKS5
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

- HTTP/2 只覆盖反向代理的上游目标；客户端侧 h2c / Extended CONNECT 尚未实现。
- 非 MITM 的 TCP  CONNECT 仅做隧道，不执行规则改写（whistle 同样需要 MITM 才能改 HTTPS）。
- Weinre / Console / Composer 等内置工具未移植，可用 `script://` 插件钩子扩展。
- 控制台是无构建依赖的极简实现，插件 UI 目前只暴露元数据列表。
