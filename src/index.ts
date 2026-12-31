/**
 * jproxy 公共 API：核心能力均可作为 npm 模块直接引入。
 * @module jproxy
 */

export * from './types';

export { DEFAULT_PROXY_PORT, DEFAULT_MANAGE_PORT, BUILTIN_OPERATORS, PRODUCT_NAME } from './core/constants';
export { parseHeaderText, lowerHeaders, resolveValue, normalizeProxyAddress, mimeOf, safeJson, isManagementAuthority } from './core/util';
export {
  configDir,
  configPath,
  pidPath,
  loadConfig,
  saveConfig,
  resolveRulesPaths,
  loadRules,
  initializeRules,
  migrateLegacyRules,
  isDefaultRules,
  saveRules,
  atomicWriteFile,
  watchRulesFile,
  readPid,
  writePid,
  removePid,
  isProcessAlive
} from './core/config';
export type { JProxyConfig, StoredRules, RulesPaths, LegacyRulesCandidate } from './core/config';
export {
  instancePath,
  controlPath,
  readInstance,
  writeInstance,
  acquireInstance,
  releaseInstance,
  probePort,
  resolveInstance,
  candidatePorts,
  resolveStartPort,
  isPortInUseError,
  instanceInfoFromStatus,
  PORT_FALLBACK_ATTEMPTS,
  describeInstanceResolution,
  localInstanceIdentity,
  writeStopControl,
  readStopControl,
  removeStopControl,
  requestInstanceStop
} from './core/instance';
export type { InstanceInfo, InstanceOwner, InstanceResolution, InstancePortResolution, PortStatus, StopControl } from './core/instance';
export { CaptureStore, captureToJson, captureToSummary, isManagementCapture } from './core/capture-store';
export { decodeCaptureBody, decodeCaptureBodyAsync } from './core/capture-body';
export type { CaptureFacets, CaptureJson, CaptureRuleFacet, CaptureSummary } from './core/capture-store';
export { toHar, toHarEntry, toHarAsync } from './core/har';
export {
  detectCaptureImportFormat,
  normalizeImportHeaders,
  parseCaptureImport,
  parseHar,
  parseJproxyJson
} from './core/capture-import';
export type { CaptureImportFormat, CaptureImportOptions, CaptureImportResult } from './core/capture-import';

export {
  RuleEngine,
  parseRules,
  serializeRules,
  parseOperators,
  compilePattern,
  matchRule,
  matchRules,
  wildcardToRegExp,
  createBuiltinOperators,
  parseReplaceExpression,
  registerScriptHandler,
  validateRules,
  extractValueRefs,
  testPattern,
  getOperatorReference,
  describeOperator,
  defaultRulesComment
} from './rules';
export type { RuleEngineOptions, RuleIssue, RuleValidation, OperatorReference } from './rules';

export {
  registerPlugin,
  unregisterPlugin,
  getPlugins,
  getPlugin,
  getPluginSource,
  getPluginDescriptors,
  unregisterLoadedPlugins,
  applyPlugins
} from './plugin';
export type { PluginDescriptor } from './plugin';
export {
  defaultPluginsDir,
  resolvePluginsDir,
  discoverPluginEntries,
  resolveEntryFile,
  getPluginReport,
  loadPlugins,
  reloadPlugins,
  addPluginEntry,
  removePluginEntry,
  scaffoldPlugin,
  pluginTemplate
} from './plugin/loader';
export type { PluginLoadError, PluginLoadReport, LoadPluginsOptions } from './plugin/loader';

export { CertificateManager, ensureCA, defaultCADir, caInstallCommand, installCaCert, isCaTrusted } from './cert/ca';
export type { CAPaths, LeafMaterial, CaInstallResult } from './cert/ca';

export * from './proxy';

export { ManageServer, dashboardHtml } from './manage/server';
export type { ManageServerOptions } from './manage/server';

export { runCLI } from './cli';
export { isLoopbackAddress, isManageRequest, denyManagement } from './cli';

/** AI 与自动化接入：脱敏、聚合分析、本地 API 客户端与 MCP server */
export {
  REDACTED,
  SENSITIVE_HEADERS,
  SENSITIVE_QUERY_KEYS,
  SENSITIVE_BODY_KEYS,
  redactUrl,
  redactHeaders,
  redactJsonValue,
  redactInlineSecrets,
  redactBodyText,
  redactCaptureSummary,
  redactCaptureDetail,
  redactHar
} from './ai/redact';
export { analyzeCaptures, formatAnalysisMarkdown } from './ai/analyze';
export type {
  CaptureLike,
  AnalyzeOptions,
  HostStat,
  DuplicateStat,
  TopCapture,
  RuleMatchStat,
  CaptureAnalysis
} from './ai/analyze';
export { JProxyApiClient, JProxyApiError } from './ai/client';
export type { JProxyClientOptions, CapturesQuery, ExportHarQuery } from './ai/client';
export {
  MCP_PROTOCOL_VERSION,
  MCP_TOOLS,
  MCP_RESOURCES,
  API_DOCS_MARKDOWN,
  createMcpHandler,
  runMcpServer
} from './ai/mcp';
export type { McpServerOptions } from './ai/mcp';
