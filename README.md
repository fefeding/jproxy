# jProxy

[English](./README.md) | [中文](./README.zh-CN.md)

A rule-driven, cross-platform network debugger. Its "core library + consumers" layout follows [pptx-parser](https://github.com/fefeding/pptx-parser); its features are modeled after [whistle](https://github.com/avwo/whistle), with reverse proxy, SOCKS5 and a VS Code extension built in.

The core is TypeScript. Transport uses Node's built-in `http`/`https`/`tls`/`net`, certificate signing uses `node-forge`, and WebSocket uses `ws`.

## Features

| Feature | Status | Notes |
| --- | --- | --- |
| HTTP forward proxy | Implemented | Absolute-URL requests; request/response header and body rewriting |
| HTTPS MITM | Implemented | Local CA, dynamic per-host certificates and SNI; rules apply to decrypted traffic |
| HTTP/2 upstream and client | Implemented | `http2://`/`h2c://` upstreams with session reuse; h2c listener (`h2Port`) and ALPN `h2` on MITM |
| WebSocket | Implemented | Upgrade tunnels plus RFC6455 frame capture; text frames can be rewritten via `ctx.meta.wsRewrite` |
| TCP / CONNECT tunnel | Implemented | Raw bidirectional forwarding without MITM |
| SOCKS5 | Implemented | CONNECT and UDP ASSOCIATE, optional username/password auth, rules and capture integration |
| Reverse proxy | Implemented | Path routing, Host rewrite, TLS termination, validated WS/WSS pass-through and rule reuse |
| Rewrite operators | Implemented | 22 built-ins; custom operators are pluggable |
| Capture / management UI | Implemented | Web console: rule editor, filtered capture table with tabs by matched rule + per-package imported tabs, HAR / jProxy JSON import, multi-format export, pause, live SSE, system proxy and plugin panels |
| npm module | Implemented | ESM/CJS with `.d.ts` entries |
| VS Code extension | Implemented | Start/stop proxy, capture tree, rule editor, dashboard and configurable ports |
| Reliability | Implemented | Connect/response timeouts, aborted-response handling, upstream-proxy Basic auth, IPv6 support |
| HTTP/2 Extended CONNECT (RFC8441) | Planned | h2c and ALPN h2 are implemented; extended CONNECT is not |
| Built-in Weinre / Console / Composer tools | Planned | Extendable through `script://` plugin hooks |
| Rule-level rewriting of arbitrary TCP protocols | Planned | TCP/CONNECT remains tunnel-only; SOCKS5 UDP frames are covered |

## Install and CLI

```bash
npm i -g @fefeding/jproxy   # or: npm run build in this repo, then node bin/jproxy.js
jproxy --version
jproxy ca                     # generate CA; ca status / ca hint / ca install are also available
jproxy start                  # proxy and console share one listener (default 9981)
jproxy start --port 8888 --h2-port 8889 --no-mitm --daemon
jproxy proxy 127.0.0.1:9981   # set the system proxy (0 disables it; macOS/Windows/GNOME/env)
jproxy rule list              # list/add/enable/disable/delete/edit rules
jproxy plugin init my-plugin  # scaffold a plugin; also list/add/remove/path/doctor/reload
jproxy status
jproxy stop
jproxy captures --q api.example.com --limit 50   # list captures from the running instance
jproxy analyze                                   # aggregate traffic report (redacted by default)
jproxy export --out ./traffic.har --redact        # export a redacted HAR
jproxy mcp                                        # start the stdio MCP server
```

Open <http://127.0.0.1:9981/> to edit rules and inspect captures. The proxy and console share one listener; management routes are loopback-only and return 403 for LAN clients.

If `9981` is occupied by another process, the CLI and editor extensions share one deterministic fallback sequence (default `9981~10080`) and converge on the same free port automatically. The actual port appears in the startup log, status bar, and `jproxy status`; point your system/browser proxy to that port. An existing jProxy instance on any candidate port is reused instead of starting a second listener.

## npm module

```ts
import { startForwardProxy, startReverseProxy, startSocks5, RuleEngine } from '@fefeding/jproxy';

// Forward proxy (port 0 = OS-assigned; useful in tests)
const proxy = await startForwardProxy({
  port: 0,
  h2Port: 0, // optional h2c prior-knowledge listener (0 = OS-assigned)
  mitm: true, // MITM also negotiates ALPN h2
  rules: `api.example.com  resHeaders://{"x-mock":"true"}  resBody://{"ok":true}`,
  onCapture: (ctx) => console.log(ctx.method, ctx.url, ctx.statusCode)
});
console.log(proxy.listeningPort);

// Reverse proxy: /api/* -> http://127.0.0.1:3000/v1/*
const reverse = await startReverseProxy({
  port: 8080,
  routes: [{ path: '/api', target: 'http://127.0.0.1:3000/v1' }]
});

// SOCKS5: CONNECT + UDP ASSOCIATE, with the same rule engine and capture callback
const socks = await startSocks5({
  port: 1080,
  rules: 'example.com  resHeaders://{"x-mock":"true"}',
  onCapture: (ctx) => console.log(ctx.method, ctx.url)
});
```

Use the rule engine on its own, without starting a network service:

```ts
const engine = new RuleEngine({ raw: 'example.com  resBody://hello' });
await engine.applyRequest(ctx); // ctx is built with createRequestContext
await engine.applyResponse(ctx);
```

## Rule syntax

Like whistle: **match pattern + one or more `operator://value`**. Supports `#` comments, `!` disabling and `@group` grouping. An upstream target may also be written directly as a bare address or URL (equivalent to `target://`); the original request path is preserved.

````txt
# Exact host + path
api.example.com/v1/*  resHeaders://{"x-env":"test"}  resBody://{mockJson}

# Forward to an upstream target (bare address or URL)
test.example.com/jv/*  127.0.0.1:8080
other.example.com/*  http://127.0.0.1:8080  reqHeaders://x-forwarded-proto=https

# Wildcard host
*.example.com  proxy://127.0.0.1:8888

# Regex against the full URL
/https?:\/\/test\.example\.com\/api\/\d+/i  statusCode://418

# Path only
/health-check  file://./fixtures/health.json

# Value block ({name} reference)
```mockJson
{"ok":true,"from":"jproxy"}
```
````

| Operator | Purpose |
| --- | --- |
| `target` | Forward to an upstream target; bare `127.0.0.1:8080` equals `target://127.0.0.1:8080` |
| `excludeFilter` | Skip the whole rule when the URL matches the pattern (whistle compatible) |
| `host` / `realIp` | Rewrite Host / X-Forwarded-For |
| `proxy` | Forward to another upstream proxy (HTTP CONNECT chain) |
| `method` / `urlParams` | Rewrite method and query parameters |
| `reqHeaders` / `resHeaders` | Rewrite request/response headers (JSON or `Key: value` text) |
| `resCookies` | Write response `Set-Cookie` (supports `{valueName}`) |
| `reqBody` / `resBody` | Replace request/response bodies |
| `reqReplace` / `resReplace` | Regex replacement, `/regex/flags=replacement` |
| `statusCode` | Rewrite the response status |
| `redirect` | Return a redirect directly; supports `redirect://302 https://...` |
| `cache` / `disableCache` | Set cache headers |
| `delay` | Delay the response (ms) |
| `file` | Respond directly from a local file |
| `log` | Write to captures and the console |
| `script` | Invoke a plugin-registered script hook |

The console Rules page has Simple / Advanced tabs. Simple edits common fields in a form (pattern, target, headers, status, body); Advanced keeps the full text editor. Both share the same rule text and validation flow.

Rule priority: `exact > wildcard > regexp > path > all`; same priority follows file order. Lower-priority rules are applied first so more specific rules can override general ones.

For WebSocket upgrades, decoded frames are recorded on `ctx.meta.wsFrames` (`{ direction, opcode, length, text? }`). A script hook or plugin can set `ctx.meta.wsRewrite = (direction, text) => rewrittenText` to rewrite text frames; binary and control frames pass through unchanged.

## Reverse proxy

In `jproxy.config.json` (`~/.jproxy/config.json`):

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

The reverse proxy also runs through the rule engine, so `resBody://`, `resHeaders://`, etc. can rewrite backend responses.

## Plugins

CLI and VS Code automatically load plugins on startup; the console **Plugins** page shows loaded plugins, load errors, and an install/develop guide.

### Install and enable

The default plugin directory is `~/.jproxy/plugins` (override with `JPROXY_PLUGINS_DIR`, `pluginsDir` in `config.json`, or switch the whole config root with `JPROXY_HOME`). Unless `plugins` is explicitly configured in `config.json`, `.cjs`/`.js`/`.mjs` files and directories with `package.json` are auto-discovered there. With `plugins: [...]`, only listed file/directory paths or npm package names (installed under `~/.jproxy/plugins/node_modules`) are loaded.

```bash
jproxy plugin path                         # print plugin directory
jproxy plugin init my-plugin               # scaffold ~/.jproxy/plugins/my-plugin.cjs
jproxy plugin add ./my-plugin.cjs          # register in config.json (auto-discovery works without add)
jproxy plugin add jproxy-plugin-foo --install   # npm install into plugin dir + register
jproxy plugin list                         # list loaded plugins and operators
jproxy plugin doctor                       # inspect load errors
jproxy plugin reload                       # hot-reload the running instance (or click Reload in the UI)
jproxy plugin remove my-plugin             # remove from config.json
```

Reload (`jproxy plugin reload` or the UI button) or restart after changing a plugin. A failing plugin is reported as an error without blocking proxy startup.

### Develop a plugin

Export a `JProxyPlugin` object (`module.exports`, `exports.plugin`, `export default`, an array of plugins, or a `(api) => void` factory):

```js
// ~/.jproxy/plugins/my-plugin.cjs
module.exports = {
  name: 'my-plugin',
  version: '1.0.0',
  description: 'Example plugin',
  ui: { title: 'My plugin', viewType: 'tools' },
  operators: [{
    name: 'x-trace',
    onRequest(value, api) {
      api.ctx.reqHeaders['x-trace'] = api.resolve(value);
    }
  }],
  scripts: {
    myHook: (_name, ctx) => { ctx.meta.hooked = true; }
  }
};
```

Use `example.com  x-trace://abc` or `script://myHook` in a rule. Operator names cannot collide with built-ins. `ui.viewType` only groups metadata cards; third-party frontend assets are not loaded (CSP).

When embedding jProxy as a library, `registerPlugin()` remains available; `loadPlugins()` / `reloadPlugins()` / `getPluginDescriptors()` are also exported. Management endpoints: `/api/plugins`, `/api/plugins/status`, `/api/plugins/reload` (see `API.md`).

> Security: plugins run as Node code inside the proxy process. Only load directories and packages you trust.

## VS Code extension

The `vscode/` subdirectory follows pptx-parser: it **does not consume the published npm package**. Instead, `esbuild.js` aliases the repo root's `../src/index.ts` directly into `dist/extension.js` and `dist/webview.js`.

```bash
cd vscode && npm install && npm run compile
# Press F5 to launch the Extension Development Host; Cmd/Ctrl+R to reload
npm run type-check && npm run package
```

The webview is a **single-file IIFE with inline scripts**; no ESM or dynamic `import()`, to avoid CSP compatibility issues in VS Code and its forks.

Extra command palette entries: **Send Capture Analysis to AI Chat**, **Export Captures as HAR** (optional redaction), and **Copy MCP Configuration**.

## AI / MCP integration

Add [`mcp.json`](./mcp.json) to your AI tool (or run `jProxy: Copy MCP Configuration` in VS Code):

```json
{ "mcpServers": { "jproxy": { "command": "npx", "args": ["-y", "@fefeding/jproxy", "mcp"] } } }
```

`jproxy mcp` discovers the running instance from `~/.jproxy/instance.json` and exposes 13 tools (status, captures, detail, analysis, HAR export, rules read/validate/test/update, operators, pause/clear, CA) plus 5 resources including `jproxy://api-docs`. AI-facing tools redact sensitive headers, query parameters and body fields by default; destructive tools require `confirm: true`. See [API.md](./API.md) for the full local management API.

## Development

```bash
npm install
npm run type-check
npm run test:run     # vitest across rules/proxy/MITM/HTTP2/WS frames/SOCKS5 UDP/CLI/UI
npm run test:coverage # coverage report with enforced thresholds
npm run build        # Rollup: dist/jproxy.{esm,cjs}, dist/console.js and dist/index.d.ts
```

See [PROJECT_STRUCTURE.md](./PROJECT_STRUCTURE.md) for the directory layout.

## License

MIT
