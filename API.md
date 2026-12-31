# jProxy 管理 API 与 AI 接入

运行中的 jProxy 实例（CLI 或 VS Code 扩展）同时提供代理端口与本地管理 API，默认同为 `127.0.0.1:9981`。管理端只接受 loopback Host，禁止跨域写请求。

## 实例发现与鉴权

宿主启动后把实例信息写入 `~/.jproxy/instance.json`：

```json
{
  "pid": 12345,
  "port": 9981,
  "owner": "vscode",
  "startedAt": 1798532114255,
  "rulesFile": "C:\\Users\\you\\.jproxy\\rules.txt",
  "manageToken": "<32 位十六进制本地令牌>",
  "app": "WorkBuddy Code CN",
  "host": "your-machine",
  "workspace": "jproxy"
}
```

- `manageToken` 是本机客户端的鉴权凭据，仅存于用户目录、不通过 `/api/status` 暴露；任何本机进程可读，请勿把 `instance.json` 或原始 token 分享出去。
- 除 `GET /api/status` 外，所有 `/api/*` 请求都要带 `x-jproxy-token: <manageToken>`（也兼容 `?token=` 查询参数，但推荐用 header 以免进入日志）。
- `JProxyApiClient` 会自动读取 `instance.json` 并附带 token，调用方无需接触它。

```bash
# 示例：读取抓包摘要（把 TOKEN 换成 instance.json 中的 manageToken）
curl -sS -H "x-jproxy-token: $TOKEN" "http://127.0.0.1:9981/api/captures?limit=50"
```

## HTTP 端点

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/status` | 产品版本、抓包数、抓包暂停态、规则数、MITM、端口与实例身份 |
| GET | `/api/events` | SSE 实时事件（`status` / `captures` / `rules`） |
| GET | `/api/captures?q=&rule=&limit=&source=&package=&unmatched=` | 抓包摘要列表，`limit` 默认 200、最大 500；`q` 支持关键字过滤，`rule` 按命中规则过滤，`source=imported&package=<包名>` 读指定导入包，`unmatched=1` 只看未命中规则的记录；返回含 `ruleFacets` 与 `importTabs` 等 TAB 计数 |
| POST | `/api/captures/import` | 导入外部抓包：body `{"content": "...", "filename": "x.har"}`，或直接提交 HAR 1.2 / jProxy JSON 文本；每个文件名创建一个导入包 TAB，同名包覆盖导入 |
| GET | `/api/captures/:id` | 单条详情：解码后的请求/响应头体、时序、二进制标记与命中规则对象 |
| GET | `/api/captures/:id/har` | 单条 HAR 1.2 |
| DELETE | `/api/captures/:id` | 删除单条抓包（实时或导入） |
| DELETE | `/api/captures?source=imported&package=<包名>` | 清空抓包；带 `package` 只清空对应导入包，仅带 `source=imported` 清空全部导入包 |
| GET / POST | `/api/captures/pause` | 查询暂停态；POST body `{"paused": true\|false}` |
| GET | `/api/export?q=&rule=&ids=&source=&unmatched=` | 导出 HAR 1.2 附件；`ids` 为逗号分隔的抓包 id，按传入顺序保留；支持 `source=imported` |
| GET / PUT | `/api/rules` | 读取/保存规则；PUT body `{"raw": "...", "values": {...}}`，校验失败返回 422 |
| POST | `/api/rules/validate` | 校验候选规则文本（不落盘） |
| POST | `/api/rules/test` | 测试模式匹配；body `{"pattern": "...", "url": "..."}` |
| GET | `/api/operators` | 内置操作符参考与自定义操作符名 |
| GET | `/api/plugins` | 已加载插件（`description`/`source`/`operators`/`scripts`/`ui`） |
| GET | `/api/plugins/status` | 插件目录 `dir`、模式 `auto`、`configured` 列表与加载错误 `errors` |
| POST | `/api/plugins/reload` | 从磁盘重新加载插件并注入当前规则引擎 |
| GET | `/api/ca` | CA 证书路径、信任状态与安装命令 |
| GET | `/api/ca/cert` | 下载 CA 证书 |
| POST | `/api/ca/install` | 安装根证书到系统信任库 |
| POST | `/api/mitm` | 切换 MITM；body `{"enabled": true\|false}` |
| POST | `/api/system-proxy` | 设置/关闭系统代理；body `{"address": "127.0.0.1:9981"\|null}` |

抓包摘要字段：`id, startedAt, method, url, host, path, isHttps, statusCode, isWebSocket, error, timing, httpVersion, remoteIp, clientPort, targetIp, targetPort, upstreamUrl, upstreamProxy, matchedRules, reqBodySize, resBodySize, mimeType`。其中 `reqBodySize`/`resBodySize` 是传输层字节数（压缩后），详情与 HAR 的 `content.size` 是解码后大小。

## CLI（无需源码或手工调 API）

```bash
jproxy captures --q api.example.com --limit 50   # 摘要列表；--json 输出结构化数据
jproxy analyze                                   # 聚合分析 Markdown（默认脱敏）
jproxy analyze --format json --no-redact          # 结构化分析 / 保留原始 URL
jproxy export --out ./traffic.har --redact        # 导出 HAR，--redact 脱敏敏感字段
jproxy mcp                                        # 以 stdio 启动 MCP server
```

## MCP（AI 助手直接调用）

`jproxy mcp` 实现 JSON-RPC 2.0 over stdio（MCP `2024-11-05`），零额外运行时依赖，自动发现运行中的实例并读取 token。配置示例见根目录 `mcp.json`，也可在 VS Code 中运行 **jProxy: 复制 MCP 配置**。

暴露的能力：

- **工具（13 个）**：`jproxy_status`、`jproxy_captures`、`jproxy_capture_detail`、`jproxy_analyze`、`jproxy_export_har`、`jproxy_rules_get`、`jproxy_rules_validate`、`jproxy_rules_test`、`jproxy_rules_update`、`jproxy_operators`、`jproxy_pause_captures`、`jproxy_clear_captures`、`jproxy_ca`。
- **资源**：`jproxy://status`、`jproxy://captures`、`jproxy://analysis`、`jproxy://rules`、`jproxy://api-docs`（内嵌本页速查，AI 无需读源码）。
- **Prompts**：`analyze-traffic`、`debug-rule`。

写操作保护：`jproxy_rules_update`（写入前先校验）与 `jproxy_clear_captures` 必须显式传入 `confirm: true`；`jproxy_export_har` 只写系统临时目录（自定义 `outputPath` 亦限定在该目录内）并返回路径，避免大 HAR 塞满对话上下文或覆盖任意文件。

## 脱敏策略

原始 HTTP 管理 API 返回未脱敏数据（与控制台一致）。面向 AI 的路径（MCP 工具默认、CLI `analyze` 默认、CLI `export --redact`、VS Code 的「发送抓包分析到 AI 对话」及「脱敏导出」）会调用 `redactUrl` / `redactHeaders` / `redactBodyText` / `redactHar`：

- 敏感头：`authorization`、`cookie`、`set-cookie`、`x-jproxy-token`、`x-api-key` 等 → `[REDACTED]`
- 敏感查询参数：`token`、`login_id`、`biz_token`、`account_id`、`password`、`newticket`、`ticket`、`a8key`、`skey`、`signature` 等
- 敏感正文字段：上述字段及 `uid`、`nickname`、`idcard`、`mobile`、`phone`、`email`、`address`、`openid` 等；数字等非字符串值同样脱敏（支持 JSON 递归、双重编码 JSON 与非 JSON 行内片段，含 `Bearer`/`Basic` 凭据）
- HAR Cookie、详情的 `reqBase64`/`resBase64` 以及摘要的 `url`/`upstreamUrl`/`path` 在脱敏模式下统一处理；Cookie 与二进制正文无条件替换

脱敏保留请求结构，只替换值，便于 AI 分析链路而不接触凭据。
