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
  describeInstanceResolution,
  localInstanceIdentity,
  writeStopControl,
  readStopControl,
  removeStopControl,
  requestInstanceStop
} from './core/instance';
export type { InstanceInfo, InstanceOwner, InstanceResolution, PortStatus, StopControl } from './core/instance';
export { CaptureStore, captureToJson, captureToSummary, isManagementCapture } from './core/capture-store';
export { decodeCaptureBody, decodeCaptureBodyAsync } from './core/capture-body';
export type { CaptureJson, CaptureSummary } from './core/capture-store';
export { toHar, toHarEntry, toHarAsync } from './core/har';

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

export { CertificateManager, ensureCA, defaultCADir, caInstallCommand, installCaCert, isCaTrusted } from './cert/ca';
export type { CAPaths, LeafMaterial, CaInstallResult } from './cert/ca';

export * from './proxy';

export { ManageServer, dashboardHtml } from './manage/server';
export type { ManageServerOptions } from './manage/server';

export { runCLI } from './cli';
export { isLoopbackAddress, isManageRequest, denyManagement } from './cli';
