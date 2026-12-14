/**
 * jproxy 公共 API：核心能力均可作为 npm 模块直接引入。
 * @module jproxy
 */

export * from './types';

export { DEFAULT_PROXY_PORT, DEFAULT_MANAGE_PORT, BUILTIN_OPERATORS, PRODUCT_NAME } from './core/constants';
export { parseHeaderText, lowerHeaders, resolveValue, normalizeProxyAddress, mimeOf, safeJson } from './core/util';
export {
  configDir,
  configPath,
  pidPath,
  loadConfig,
  saveConfig,
  loadRules,
  saveRules,
  readPid,
  writePid,
  removePid,
  isProcessAlive
} from './core/config';
export type { JProxyConfig, StoredRules } from './core/config';
export { CaptureStore, captureToJson, captureToSummary } from './core/capture-store';
export type { CaptureJson, CaptureSummary } from './core/capture-store';
export { toHar, toHarEntry } from './core/har';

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

export { registerPlugin, unregisterPlugin, getPlugins, getPlugin, applyPlugins } from './plugin';

export { CertificateManager, ensureCA, defaultCADir } from './cert/ca';
export type { CAPaths, LeafMaterial } from './cert/ca';

export * from './proxy';

export { ManageServer, dashboardHtml } from './manage/server';
export type { ManageServerOptions } from './manage/server';

export { runCLI } from './cli';
