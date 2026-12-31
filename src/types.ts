/**
 * 全局共享契约类型。core / rules / proxy / cli / vscode 均依赖本文件，
 * 保持与 UI 无关，避免把 Node 特定实现泄漏到公共 API。
 * @module types
 */

/** 规则匹配模式 */
export type PatternType = 'all' | 'exact' | 'wildcard' | 'path' | 'regexp';

/** 单条规则中的一个 operator://value 片段 */
export interface RuleOperatorEntry {
  name: string;
  value: string;
  /** 原始片段，便于 UI 回显 */
  raw: string;
}

/** 解析后的规则 */
export interface ProxyRule {
  id: string;
  line: number;
  /** 规则原文（不含注释） */
  raw: string;
  pattern: string;
  patternType: PatternType;
  regex?: RegExp;
  /** 匹配的 host（如有） */
  hostPart?: string;
  /** 匹配的 path 前缀（如有） */
  pathPart?: string;
  operators: RuleOperatorEntry[];
  enabled: boolean;
  group?: string;
  /** 来源规则集名称（CLI/VSCode 可区分多个配置） */
  source?: string;
}

/** 规则集：规则 + 值表（```name ... ```） */
export interface RuleSet {
  rules: ProxyRule[];
  values: Record<string, string>;
  raw: string;
}

/** 一次请求的完整上下文，操作符、抓包记录、UI 均读写它 */
export interface RequestContext {
  id: string;
  startedAt: number;
  endedAt?: number;
  method: string;
  /** 完整 URL，例如 https://example.com/a?b=1 */
  url: string;
  path: string;
  host: string;
  isHttps: boolean;
  httpVersion: string;
  reqHeaders: Record<string, string>;
  resHeaders: Record<string, string>;
  reqBody: Buffer | null;
  resBody: Buffer | null;
  statusCode: number;
  statusMessage?: string;
  remoteIp?: string;
  clientPort?: number;
  /** 实际连接到的目标 IP / 端口（未建立上游连接时为空） */
  targetIp?: string;
  targetPort?: number;
  matchedRules: ProxyRule[];
  /** 规则改写的目标地址 */
  upstreamUrl?: string;
  /** proxy:// 指定的上游代理 host:port */
  upstreamProxy?: string;
  /** 规则产生的直接响应（不再访问上游） */
  shortCircuit?: {
    statusCode: number;
    headers: Record<string, string>;
    body: Buffer;
  };
  /** 连接/读写耗时（毫秒） */
  timing: {
    dns?: number;
    connect?: number;
    firstByte?: number;
    duration?: number;
  };
  /** 插件自定义数据 */
  meta: Record<string, unknown>;
  /** 是否是 WebSocket 升级请求 */
  isWebSocket?: boolean;
  /** 错误说明（抓包列表展示） */
  error?: string;
  /** 是否为外部导入的抓包（HAR / JSON） */
  imported?: boolean;
  /** 导入来源（文件名） */
  importSource?: string;
  /** 导入文件格式 */
  importFormat?: 'har' | 'json';
  /** 导入时间（毫秒时间戳） */
  importedAt?: number;
}

/** 传给操作符的受限 API，避免操作符直接触碰 socket */
export interface OperatorApi {
  ctx: RequestContext;
  values: Record<string, string>;
  /** 解析 {name} 引用 */
  resolve(value: string): string;
  log(message: string): void;
}

/** 可注册的操作符（规则引擎扩展点） */
export interface Operator {
  name: string;
  description?: string;
  /** 请求发出前执行 */
  onRequest?(value: string, api: OperatorApi): void | Promise<void>;
  /** 响应返回客户端前执行 */
  onResponse?(value: string, api: OperatorApi): void | Promise<void>;
}

/** 脚本钩子（script:// 操作符的扩展点） */
export type ScriptHandler = (name: string, ctx: RequestContext) => void | Promise<void>;

/** 插件契约：可同时提供操作符、脚本钩子与 UI 元信息 */
export interface JProxyPlugin {
  name: string;
  version?: string;
  description?: string;
  operators?: Operator[];
  scripts?: Record<string, ScriptHandler>;
  /** 供 VSCode/管理界面展示 */
  ui?: {
    label?: string;
    title?: string;
    viewType?: string;
  };
}

/** 正向代理服务配置 */
export interface ForwardProxyOptions {
  port: number;
  host?: string;
  /** 规则文件内容（移入 ruleStore 后可选） */
  rules?: string;
  values?: Record<string, string>;
  /** 是否启用 HTTPS MITM（需先初始化 CA） */
  mitm?: boolean;
  /** CA 目录 */
  caDir?: string;
  /** 上游代理（未被规则覆盖时使用） */
  upstreamProxy?: string;
  /**
   * 可选独立 h2c 明文监听器（port:0 由系统分配，实际端口见 ForwardProxy.h2ListeningPort）。
   * 主 listener 保持 HTTP/1.1，避免 HTTP/2 preface 与 CONNECT / WebSocket upgrade 争用同一个解析器；
   * MITM TLS 则通过 ALPN 协商 h2 / http/1.1，无需额外端口。
   */
  h2Port?: number;
  /** 抓包回调 */
  onCapture?: (ctx: RequestContext) => void;
  /** 请求日志 */
  onLog?: (message: string) => void;
}

/** 反向代理路由 */
export interface ReverseRoute {
  /** 监听路径前缀，默认 '/' */
  path?: string;
  /** 目标地址，支持 http:// https:// http2://（TLS h2） h2c://（明文 prior-knowledge h2） ws:// */
  target: string;
  /** 是否改写 Host 头为目标 host */
  changeOrigin?: boolean;
  /** 附加请求头 */
  headers?: Record<string, string>;
}

/** 反向代理服务配置 */
export interface ReverseProxyOptions {
  port: number;
  host?: string;
  /** 是否启用 TLS（需提供 cert/key） */
  tls?: { cert: string; key: string };
  routes: ReverseRoute[];
  /** 复用规则引擎改写响应 */
  rules?: string;
  values?: Record<string, string>;
  onCapture?: (ctx: RequestContext) => void;
  onLog?: (message: string) => void;
}

/** SOCKS5 服务配置 */
export interface Socks5Options {
  port: number;
  host?: string;
  /** 用户名/密码；不填则仅允许无认证 */
  auth?: { username: string; password: string };
  onLog?: (message: string) => void;
}

/** 统一的服务句柄 */
export interface ProxyHandle {
  close(): Promise<void>;
  /** 实际监听端口（port:0 时用于测试） */
  readonly listeningPort: number;
}
