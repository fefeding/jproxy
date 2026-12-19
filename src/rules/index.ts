export { RuleEngine } from './engine';
export type { RuleEngineOptions } from './engine';
export { parseRules, serializeRules, parseOperators, compilePattern, wildcardToRegExp, RULE_ID_MARKER } from './parser';
export { matchRule, matchRules } from './matcher';
export {
  createBuiltinOperators,
  parseReplaceExpression,
  registerScriptHandler,
  getScriptHandler
} from './operators';
export { validateRules, extractValueRefs, testPattern } from './validate';
export type { RuleIssue, RuleValidation, IssueSeverity } from './validate';
export { getOperatorReference, describeOperator, defaultRulesComment } from './reference';
export type { OperatorReference } from './reference';
