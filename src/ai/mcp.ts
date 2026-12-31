/**
 * 零依赖 MCP（Model Context Protocol）server：通过 stdio 暴露 jProxy 抓包、分析与规则能力。
 * 让 AI 助手直接读取运行中代理的流量，而不必访问仓库源码或手工拼接管理 API。
 * @module ai/mcp
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { getVersion } from '../core/har';
import { JProxyApiClient } from './client';
import { escapeMarkdownCell, formatAnalysisMarkdown } from './analyze';
import { redactCaptureSummary } from './redact';

export const MCP_PROTOCOL_VERSION = '2024-11-05';

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: number | string | null;
  method?: string;
  params?: Record<string, unknown>;
}

interface McpContent {
  type: 'text';
  text: string;
}

interface McpResult {
  content: McpContent[];
  isError?: boolean;
  [key: string]: unknown;
}

export interface McpTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface McpResource {
  uri: string;
  name: string;
  description: string;
  mimeType: string;
}

const str = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined);
const num = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined;
const bool = (value: unknown): boolean | undefined => (typeof value === 'boolean' ? value : undefined);

function toolText(data: unknown): McpResult {
  return { content: [{ type: 'text', text: typeof data === 'string' ? data : JSON.stringify(data, null, 2) }] };
}

function toolError(err: unknown): McpResult {
  const message = err instanceof Error ? err.message : String(err);
  return { content: [{ type: 'text', text: `jProxy 工具调用失败：${message}` }], isError: true };
}

/** 内嵌的管理 API 速查，供 AI 通过 jproxy://api-docs 资源获取（无需读源码） */
export const API_DOCS_MARKDOWN = `# jProxy 本地管理 API

运行中实例信息位于 \`~/.jproxy/instance.json\`（含 \`port\` 与 \`manageToken\`）。
除 \`/api/status\` 外，所有 \`/api/*\` 请求必须携带 \`x-jproxy-token: <manageToken>\` 且 Host 为 loopback。
MCP 工具已封装这些细节，优先使用 \`jproxy_*\` 工具；仅在需要原始接口时使用下列 HTTP API。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | /api/status | 状态、抓包数、MITM、规则数、端口 |
| GET | /api/captures?q=&rule=&limit= | 抓包摘要列表（limit 最大 500） |
| GET | /api/captures/:id | 单条请求/响应头体及命中规则详情 |
| DELETE | /api/captures/:id | 删除单条抓包 |
| DELETE | /api/captures | 清空抓包 |
| GET/POST | /api/captures/pause | 查询/暂停或恢复抓包（body: {"paused": true/false}） |
| GET | /api/export?q=&rule=&ids= | 导出 HAR 1.2（含请求/响应正文） |
| GET/PUT | /api/rules | 读取/保存规则（PUT body: {"raw": "...", "values": {}}） |
| POST | /api/rules/validate | 校验规则文本 |
| POST | /api/rules/test | 测试模式与 URL 匹配（body: {"pattern": "...", "url": "..."}） |
| GET | /api/operators | 内置与自定义操作符 |
| GET | /api/plugins | 已注册插件（含来源与操作符） |
| GET | /api/plugins/status | 插件目录、配置的条目与加载错误 |
| POST | /api/plugins/reload | 重新加载插件并注入当前规则引擎 |
| GET | /api/ca | CA 证书路径、信任状态与安装命令 |
| GET | /api/events | SSE 实时抓包事件 |

脱敏：MCP 工具默认对 URL、Cookie、Authorization、token/newticket 等敏感头与 JSON 字段脱敏；原始 HTTP API 不脱敏。
`;

export const MCP_TOOLS: McpTool[] = [
  {
    name: 'jproxy_status',
    description: '获取运行中 jProxy 实例的状态：端口、抓包数量、MITM 开关、规则数量与实例归属。',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'jproxy_captures',
    description: '查询抓包摘要列表，支持关键字过滤、按命中规则过滤与条数限制；输出 JSON 或 Markdown。',
    inputSchema: {
      type: 'object',
      properties: {
        q: { type: 'string', description: '过滤关键字（域名/路径/状态码/方法）' },
        rule: { type: 'string', description: '仅返回命中指定规则的抓包' },
        limit: { type: 'number', description: '最多返回条数，默认 50，最大 500' },
        format: { type: 'string', enum: ['json', 'markdown'], description: '输出格式，默认 json' },
        redact: { type: 'boolean', description: '是否脱敏 URL 中的敏感参数，默认 true' }
      }
    }
  },
  {
    name: 'jproxy_capture_detail',
    description: '读取单条抓包的完整请求/响应头、正文、时序与命中规则；默认脱敏并截断超长正文。',
    inputSchema: {
      type: 'object',
      required: ['id'],
      properties: {
        id: { type: 'string', description: '抓包 id（来自 jproxy_captures）' },
        redact: { type: 'boolean', description: '是否脱敏，默认 true' },
        maxBodyChars: { type: 'number', description: '正文最大字符数，默认 8000' }
      }
    }
  },
  {
    name: 'jproxy_analyze',
    description: '一键聚合分析当前抓包：按域名/状态码/方法/协议统计、重复请求、慢请求、大响应、规则命中、安全提示与自动洞察。',
    inputSchema: {
      type: 'object',
      properties: {
        q: { type: 'string', description: '过滤关键字' },
        rule: { type: 'string', description: '按命中规则过滤' },
        limit: { type: 'number', description: '参与分析的抓包条数，默认 500' },
        topN: { type: 'number', description: '排行条数，默认 10' },
        format: { type: 'string', enum: ['markdown', 'json'], description: '输出格式，默认 markdown' },
        redact: { type: 'boolean', description: '是否脱敏 URL，默认 true' }
      }
    }
  },
  {
    name: 'jproxy_export_har',
    description: '导出 HAR 1.2 文件到磁盘并返回路径；默认脱敏，不会把大文件塞进对话上下文。',
    inputSchema: {
      type: 'object',
      properties: {
        q: { type: 'string', description: '过滤关键字' },
        rule: { type: 'string', description: '按命中规则过滤' },
        ids: { type: 'array', items: { type: 'string' }, description: '仅导出指定抓包 id' },
        redact: { type: 'boolean', description: '是否脱敏敏感字段，默认 true' },
        outputPath: { type: 'string', description: '输出路径，默认写入系统临时目录' }
      }
    }
  },
  {
    name: 'jproxy_rules_get',
    description: '读取当前规则原文、值块与校验结果，用于排查规则是否生效。',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'jproxy_rules_validate',
    description: '校验候选规则文本（不写入、不影响运行中的代理）。',
    inputSchema: {
      type: 'object',
      required: ['raw'],
      properties: {
        raw: { type: 'string', description: '规则文本' },
        values: { type: 'object', description: '值块映射' }
      }
    }
  },
  {
    name: 'jproxy_rules_test',
    description: '测试规则匹配模式与 URL 是否匹配，用于解释「为什么这条规则没命中」。',
    inputSchema: {
      type: 'object',
      required: ['pattern', 'url'],
      properties: {
        pattern: { type: 'string', description: '规则匹配模式' },
        url: { type: 'string', description: '目标 URL' }
      }
    }
  },
  {
    name: 'jproxy_rules_update',
    description: '校验并更新运行中的规则（会写入规则文件）；必须显式传 confirm=true。',
    inputSchema: {
      type: 'object',
      required: ['raw', 'confirm'],
      properties: {
        raw: { type: 'string', description: '新的完整规则文本' },
        values: { type: 'object', description: '值块映射' },
        confirm: { type: 'boolean', description: '必须为 true 才会写入' }
      }
    }
  },
  {
    name: 'jproxy_operators',
    description: '列出内置/自定义操作符与已加载插件，帮助生成正确规则。',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'jproxy_pause_captures',
    description: '暂停或恢复抓包（不删除已有记录）。',
    inputSchema: {
      type: 'object',
      required: ['paused'],
      properties: { paused: { type: 'boolean', description: 'true 暂停，false 恢复' } }
    }
  },
  {
    name: 'jproxy_clear_captures',
    description: '清空全部抓包记录；破坏性操作，必须显式传 confirm=true。',
    inputSchema: {
      type: 'object',
      required: ['confirm'],
      properties: { confirm: { type: 'boolean', description: '必须为 true' } }
    }
  },
  {
    name: 'jproxy_ca',
    description: '查看 jProxy 根证书路径、信任状态与安装命令，用于排查 HTTPS 解密问题。',
    inputSchema: { type: 'object', properties: {} }
  }
];

export const MCP_RESOURCES: McpResource[] = [
  { uri: 'jproxy://status', name: '状态', description: '运行中的 jProxy 实例状态', mimeType: 'application/json' },
  { uri: 'jproxy://captures', name: '抓包摘要', description: '最近抓包摘要（Markdown）', mimeType: 'text/markdown' },
  { uri: 'jproxy://analysis', name: '抓包分析', description: '聚合分析报告', mimeType: 'text/markdown' },
  { uri: 'jproxy://rules', name: '当前规则', description: '规则文件原文', mimeType: 'text/plain' },
  { uri: 'jproxy://api-docs', name: '管理 API 文档', description: '本地 HTTP 管理接口速查', mimeType: 'text/markdown' }
];

const PROMPTS = [
  {
    name: 'analyze-traffic',
    description: '分析 jProxy 当前抓到的请求并给出结论',
    arguments: []
  },
  {
    name: 'debug-rule',
    description: '排查某条 jProxy 规则为什么没有命中',
    arguments: [{ name: 'pattern', description: '规则匹配模式', required: true }]
  }
];

export interface McpServerOptions {
  /** 注入客户端实例或工厂，便于测试 */
  client?: JProxyApiClient;
  clientFactory?: () => JProxyApiClient;
}

/** 创建可独立测试的 MCP 消息处理器（不依赖 stdio） */
export function createMcpHandler(options: McpServerOptions = {}): {
  handle: (message: unknown) => Promise<Record<string, unknown> | null>;
  tools: McpTool[];
  resources: McpResource[];
} {
  const client = options.client || options.clientFactory?.() || new JProxyApiClient();

  async function callTool(name: string, args: Record<string, unknown>): Promise<McpResult> {
    try {
      switch (name) {
        case 'jproxy_status':
          return toolText(await client.getStatus());

        case 'jproxy_captures': {
          const limit = Math.min(500, Math.max(1, num(args.limit) || 50));
          const { total, items } = await client.getCaptures({ q: str(args.q), rule: str(args.rule), limit });
          const redact = args.redact !== false;
          const safeItems = redact ? items.map((item) => redactCaptureSummary(item)) : items;
          if (args.format === 'markdown') {
            const lines = [`# 抓包列表（共 ${total} 条，显示 ${safeItems.length} 条）`, '', '| 方法 | 状态 | 域名 | 路径 | 耗时(ms) | 命中规则 |', '| --- | ---: | --- | --- | ---: | --- |'];
            for (const item of safeItems) {
              lines.push(`| ${escapeMarkdownCell(item.method)} | ${escapeMarkdownCell(item.statusCode)} | ${escapeMarkdownCell(item.host)} | \`${escapeMarkdownCell(item.path)}\` | ${escapeMarkdownCell(item.timing?.duration || 0)} | ${escapeMarkdownCell((item.matchedRules || []).join('; '))} |`);
            }
            return toolText(lines.join('\n'));
          }
          return toolText({ total, shown: safeItems.length, items: safeItems });
        }

        case 'jproxy_capture_detail': {
          const id = str(args.id);
          if (!id) throw new Error('缺少必填参数 id');
          const maxBodyChars = Math.min(100000, Math.max(20, num(args.maxBodyChars) || 8000));
          const detail = await client.getCapture(id, { redact: args.redact !== false });
          for (const key of ['reqBody', 'resBody']) {
            const value = detail[key];
            if (typeof value === 'string' && value.length > maxBodyChars) {
              detail[key] = `${value.slice(0, maxBodyChars)}\n...[TRUNCATED ${value.length - maxBodyChars} chars]`;
            }
          }
          return toolText(detail);
        }

        case 'jproxy_analyze': {
          const result = await client.analyze({
            q: str(args.q),
            rule: str(args.rule),
            limit: num(args.limit),
            topN: num(args.topN),
            redact: args.redact !== false
          });
          return toolText(args.format === 'json' ? result.analysis : formatAnalysisMarkdown(result.analysis));
        }

        case 'jproxy_export_har': {
          const redact = args.redact !== false;
          const har = await client.exportHar({
            q: str(args.q),
            rule: str(args.rule),
            ids: Array.isArray(args.ids) ? args.ids.filter((x): x is string => typeof x === 'string') : undefined,
            redact
          });
          const tmpRoot = path.resolve(os.tmpdir());
          const requested = str(args.outputPath);
          let target = path.join(tmpRoot, `jproxy-export-${Date.now()}.har`);
          if (requested) {
            const resolved = path.resolve(requested);
            if (resolved !== tmpRoot && !resolved.startsWith(tmpRoot + path.sep)) {
              throw new Error('outputPath 必须位于系统临时目录内');
            }
            target = resolved;
          }
          await fs.writeFile(target, har, 'utf8');
          const entries = (JSON.parse(har) as { log?: { entries?: unknown[] } }).log?.entries?.length || 0;
          return toolText({ path: target, bytes: Buffer.byteLength(har), entries, redacted: redact });
        }

        case 'jproxy_rules_get':
          return toolText(await client.getRules());

        case 'jproxy_rules_validate': {
          const raw = str(args.raw);
          if (raw === undefined) throw new Error('缺少必填参数 raw');
          return toolText(await client.validateRules(raw, (args.values as Record<string, string>) || {}));
        }

        case 'jproxy_rules_test': {
          const pattern = str(args.pattern);
          const url = str(args.url);
          if (pattern === undefined || url === undefined) throw new Error('缺少必填参数 pattern / url');
          return toolText(await client.testPattern(pattern, url));
        }

        case 'jproxy_rules_update': {
          const raw = str(args.raw);
          if (raw === undefined) throw new Error('缺少必填参数 raw');
          if (args.confirm !== true) throw new Error('更新规则需显式传 confirm=true');
          const validation = await client.validateRules(raw, (args.values as Record<string, string>) || {});
          if (typeof (validation as { ok?: boolean })?.ok === 'boolean' && !(validation as { ok: boolean }).ok) {
            return { ...toolText({ saved: false, validation }), isError: true };
          }
          return toolText(await client.updateRules(raw, (args.values as Record<string, string>) || {}));
        }

        case 'jproxy_operators': {
          const [operators, plugins, pluginStatus] = await Promise.all([
            client.getOperators(),
            client.getPlugins(),
            client.getPluginStatus().catch(() => undefined)
          ]);
          return toolText({ ...operators, plugins, pluginStatus });
        }

        case 'jproxy_pause_captures': {
          const paused = bool(args.paused);
          if (paused === undefined) throw new Error('缺少必填参数 paused');
          return toolText(await client.setPaused(paused));
        }

        case 'jproxy_clear_captures':
          if (args.confirm !== true) throw new Error('清空抓包需显式传 confirm=true');
          return toolText(await client.clearCaptures());

        case 'jproxy_ca':
          return toolText(await client.getCa());

        default:
          return { content: [{ type: 'text', text: `未知工具：${name}` }], isError: true };
      }
    } catch (err) {
      return toolError(err);
    }
  }

  async function handle(message: unknown): Promise<Record<string, unknown> | null> {
    const req = message as JsonRpcRequest | null;
    if (!req || typeof req !== 'object' || req.jsonrpc !== '2.0' || typeof req.method !== 'string') {
      if (req && typeof req === 'object' && 'id' in req) {
        return { jsonrpc: '2.0', id: req.id, error: { code: -32600, message: 'Invalid Request' } };
      }
      return null;
    }
    const { id, method, params = {} } = req;
    const isNotification = id === undefined;

    let result: Record<string, unknown>;
    switch (method) {
      case 'initialize':
        result = {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: { tools: {}, resources: {}, prompts: {} },
          serverInfo: { name: 'jproxy', version: getVersion() }
        };
        break;
      case 'notifications/initialized':
        return null;
      case 'ping':
        result = {};
        break;
      case 'tools/list':
        result = { tools: MCP_TOOLS };
        break;
      case 'tools/call': {
        const name = str(params.name);
        if (!name) {
          return isNotification ? null : { jsonrpc: '2.0', id, error: { code: -32602, message: 'Invalid params: name required' } };
        }
        const args = (params.arguments && typeof params.arguments === 'object' ? params.arguments : {}) as Record<string, unknown>;
        result = await callTool(name, args);
        break;
      }
      case 'resources/list':
        result = { resources: MCP_RESOURCES };
        break;
      case 'resources/read': {
        const uri = str(params.uri);
        let text: string;
        let mimeType = 'text/plain';
        try {
          switch (uri) {
            case 'jproxy://status':
              text = JSON.stringify(await client.getStatus(), null, 2);
              mimeType = 'application/json';
              break;
            case 'jproxy://captures': {
              const { items } = await client.getCaptures({ limit: 200 });
              const lines = ['| 方法 | 状态 | 域名 | 路径 | 耗时(ms) |', '| --- | ---: | --- | --- | ---: |'];
              for (const item of items.map((entry) => redactCaptureSummary(entry))) {
                lines.push(`| ${escapeMarkdownCell(item.method)} | ${escapeMarkdownCell(item.statusCode)} | ${escapeMarkdownCell(item.host)} | \`${escapeMarkdownCell(item.path)}\` | ${escapeMarkdownCell(item.timing?.duration || 0)} |`);
              }
              text = lines.join('\n');
              mimeType = 'text/markdown';
              break;
            }
            case 'jproxy://analysis':
              text = (await client.analyze()).markdown;
              mimeType = 'text/markdown';
              break;
            case 'jproxy://rules':
              text = (await client.getRules()).raw;
              break;
            case 'jproxy://api-docs':
              text = API_DOCS_MARKDOWN;
              mimeType = 'text/markdown';
              break;
            default:
              return { jsonrpc: '2.0', id, error: { code: -32602, message: `Unknown resource: ${uri || ''}` } };
          }
        } catch (err) {
          return { jsonrpc: '2.0', id, error: { code: -32000, message: err instanceof Error ? err.message : String(err) } };
        }
        result = { contents: [{ uri, mimeType, text }] };
        break;
      }
      case 'prompts/list':
        result = { prompts: PROMPTS };
        break;
      case 'prompts/get': {
        const name = str(params.name);
        if (name === 'analyze-traffic') {
          result = {
            description: '分析 jProxy 当前抓到的请求',
            messages: [{ role: 'user', content: { type: 'text', text: '请调用 jproxy_status 和 jproxy_analyze 分析当前 jProxy 抓到的请求，指出链路来源、异常、重复请求、缓存与规则命中情况；对可疑请求再用 jproxy_capture_detail 查看脱敏后的详情。' } }]
          };
        } else if (name === 'debug-rule') {
          const pattern = str((params.arguments as Record<string, unknown> | undefined)?.pattern) || '<pattern>';
          result = {
            description: '排查规则未命中原因',
            messages: [{ role: 'user', content: { type: 'text', text: `请调用 jproxy_rules_get 查看当前规则与校验结果，用 jproxy_rules_test 验证模式 ${pattern} 与目标 URL 的匹配情况，再用 jproxy_captures 检查流量是否经过代理以及是否命中规则，给出修正建议。` } }]
          };
        } else {
          return { jsonrpc: '2.0', id, error: { code: -32602, message: `Unknown prompt: ${name || ''}` } };
        }
        break;
      }
      default:
        return isNotification ? null : { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } };
    }
    return isNotification ? null : { jsonrpc: '2.0', id, result };
  }

  return { handle, tools: MCP_TOOLS, resources: MCP_RESOURCES };
}

/** 启动 stdio MCP server：stdout 仅输出 JSON-RPC 帧，日志一律写 stderr */
export async function runMcpServer(options: McpServerOptions = {}): Promise<void> {
  const { handle } = createMcpHandler(options);
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let response: Record<string, unknown> | null;
    try {
      response = await handle(JSON.parse(trimmed));
    } catch {
      response = { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } };
    }
    if (response) process.stdout.write(`${JSON.stringify(response)}\n`);
  }
}
