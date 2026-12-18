# jProxy

[English](./README.md) | 中文

基于规则的跨平台网络调试代理，架构参考 [pptx-parser](https://github.com/fefeding/pptx-parser) 的「核心库 + 消费端」组织方式，功能对标 [whistle](https://github.com/avwo/whistle)，并额外内置反向代理、SOCKS5 与 VS Code 插件形态。

核心用 TypeScript 编写，传输层基于 Node 内置 `http`/`https`/`tls`/`net`，证书签发用 `node-forge`，WebSocket 用 `ws`。

## 能力一览

| 能力 | 状态 | 说明 |
| --- | --- | --- |
| HTTP 正向代理 | 已实现 | 绝对 URL 请求、请求/响应头体改写 |
| HTTPS MITM | 已实现 | 本地 CA + 动态域名证书 + SNI，支持规则改写解密后的流量 |
| HTTP/2 上游 | 已实现 | `http2://` 目标（反向代理链路） |
| WebSocket | 已实现 | 正向代理升级隧道 + 反向代理 WS/WSS 透传 |
| TCP / CONNECT 隧道 | 已实现 | 非 MITM 场景纯字节双向转发 |
| SOCKS5 | 已实现 | CONNECT + 可选用户名/密码认证 |
| 反向代理 | 已实现 | 路径路由、Host 改写、TLS 终结、WS 透传、规则复用 |
| 规则改写操作符 | 已实现 | 19 个内置操作符，可插拔注册自定义操作符 |
| 抓包 / 管理界面 | 已实现 | 内置 Web 控制台：规则编辑、抓包表、插件列表 |
| npm 模块 | 已实现 | ESM/CJS + `.d.ts` 多入口 |
| VS Code 插件 | 已实现 | 启停代理、状态栏抓包树、规则编辑与仪表盘 |
| 客户端侧 h2c / Extended CONNECT | 规划中 | 目前 H2 仅覆盖上游目标 |
| Weinre / Console / Composer 内置工具 | 规划中 | 可通过 `script://` 插件钩子扩展 |
| 任意 TCP 协议的规则级改写 | 规划中 | 当前 TCP 仅做隧道转发 |

## 安装与 CLI

```bash
npm i -g @fefeding/jproxy   # 或在本仓库 npm run build 后使用 node bin/jproxy.js
jproxy ca              # 生成根证书，按提示信任（HTTPS 抓包必需）
jproxy start           # 启动代理与控制台，默认共用 0.0.0.0:9981
jproxy start --port 8888 --no-mitm --daemon
jproxy proxy 127.0.0.1:9981   # 设置系统代理（0 关闭；macOS/Windows/GNOME）
jproxy status
jproxy stop
```

打开控制台 <http://127.0.0.1:9981/> 可在线编辑规则、查看抓包。代理与控制台共用同一端口；管理端仅限本机访问，局域网访问管理路径返回 403。

## npm 模块用法

```ts
import { startForwardProxy, startReverseProxy, startSocks5, RuleEngine } from '@fefeding/jproxy';

// 正向代理（端口 0 = 系统分配，便于测试）
const proxy = await startForwardProxy({
  port: 0,
  mitm: true,
  rules: `api.example.com  resHeaders://{"x-mock":"true"}  resBody://{"ok":true}`,
  onCapture: (ctx) => console.log(ctx.method, ctx.url, ctx.statusCode)
});
console.log(proxy.listeningPort);

// 反向代理：/api/* -> http://127.0.0.1:3000/v1/*
const reverse = await startReverseProxy({
  port: 8080,
  routes: [{ path: '/api', target: 'http://127.0.0.1:3000/v1' }]
});

// SOCKS5
const socks = await startSocks5({ port: 1080 });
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

```ts
import { registerPlugin, type JProxyPlugin } from '@fefeding/jproxy';

registerPlugin({
  name: 'my-operator',
  operators: [{
    name: 'x-trace',
    onRequest(value, api) {
      api.ctx.reqHeaders['x-trace'] = api.resolve(value);
    }
  }],
  scripts: {
    myHook: (_name, ctx) => { ctx.meta.hooked = true; }
  }
});
```

规则里即可写 `example.com  x-trace://abc` 或 `script://myHook`。插件列表通过管理接口的 `/api/plugins` 暴露。

## VS Code 插件

`vscode/` 子目录与 pptx-parser 一致：**不依赖已发布的 npm 包**，而是通过 `esbuild.js` 的 alias 把仓库根 `../src/index.ts` 直接编译进 `dist/extension.js` 与 `dist/webview.js`。

```bash
cd vscode && npm install && npm run compile
# F5 启动扩展开发宿主；Cmd/Ctrl+R 刷新
npm run type-check && npm run package
```

Webview 采用**单文件 IIFE + 内联 script**，不使用 ESM / 动态 import，避免 VS Code 及 fork 的 CSP 兼容问题。

## 开发

```bash
npm install
npm run type-check
npm run test:run     # vitest，61 项测试覆盖规则/代理/MITM/反向代理/WS/SOCKS5/UI
npm run build        # Rollup 输出 dist/jproxy.{esm,cjs} + dist/console.js + dist/index.d.ts
```

目录说明见 [PROJECT_STRUCTURE.md](./PROJECT_STRUCTURE.md)。

## License

MIT
