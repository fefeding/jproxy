/**
 * 规则引擎：解析 → 匹配 → 按阶段执行操作符。
 * 与代理传输层解耦，因此可被正向代理、反向代理、VSCode 插件分别复用。
 * @module rules/engine
 */

import type { JProxyPlugin, Operator, OperatorApi, ProxyRule, RequestContext, RuleSet, ScriptHandler } from '../types';
import { parseRules, wildcardToRegExp } from './parser';
import { matchRules } from './matcher';
import { createBuiltinOperators, registerScriptHandler } from './operators';
import { resolveValue } from '../core/util';

export interface RuleEngineOptions {
  raw?: string;
  values?: Record<string, string>;
  onLog?: (message: string) => void;
  /** 是否注册内置操作符，默认 true */
  builtins?: boolean;
}

export class RuleEngine {
  private readonly operators = new Map<string, Operator>();
  private ruleSet: RuleSet = { rules: [], values: {}, raw: '' };
  private onLog: (message: string) => void;

  constructor(options: RuleEngineOptions = {}) {
    this.onLog = options.onLog || (() => {});
    if (options.builtins !== false) {
      for (const operator of createBuiltinOperators()) this.registerOperator(operator);
    }
    if (options.raw !== undefined) {
      this.setRules(options.raw, options.values);
    } else if (options.values) {
      this.ruleSet.values = { ...options.values };
    }
  }

  registerOperator(operator: Operator): void {
    const added = !this.operators.has(operator.name);
    this.operators.set(operator.name, operator);
    // 插件可能在 setRules 之后才注册，重新解析规则以便识别后续自定义操作符
    if (added && this.ruleSet.raw) this.setRules(this.ruleSet.raw, this.ruleSet.values);
  }

  unregisterOperator(name: string): void {
    this.operators.delete(name);
  }

  registerScript(name: string, handler: ScriptHandler): void {
    registerScriptHandler(name, handler);
  }

  registerPlugin(plugin: JProxyPlugin): void {
    for (const operator of plugin.operators || []) this.registerOperator(operator);
    for (const [name, handler] of Object.entries(plugin.scripts || {})) this.registerScript(name, handler);
  }

  setLogSink(sink: (message: string) => void): void {
    this.onLog = sink;
  }

  setRules(raw: string, values?: Record<string, string>): void {
    const parsed = parseRules(raw, 'default', new Set(this.operators.keys()));
    this.ruleSet = {
      ...parsed,
      values: values ? { ...parsed.values, ...values } : parsed.values
    };
  }

  setRuleSet(ruleSet: RuleSet): void {
    this.ruleSet = ruleSet;
  }

  getRuleSet(): RuleSet {
    return this.ruleSet;
  }

  get values(): Record<string, string> {
    return this.ruleSet.values;
  }

  operatorNames(): string[] {
    return Array.from(this.operators.keys());
  }

  /** 仅做匹配，不改变请求 */
  match(url: string): ReturnType<typeof matchRules> {
    return matchRules(this.ruleSet.rules, url);
  }

  private api(ctx: RequestContext): OperatorApi {
    return {
      ctx,
      values: this.ruleSet.values,
      resolve: (value: string) => resolveValue(value, this.ruleSet.values),
      log: (message: string) => this.onLog(message)
    };
  }

  /** excludeFilter://pattern 命中时整条规则不生效（whistle 兼容） */
  private isExcluded(rule: ProxyRule, ctx: RequestContext): boolean {
    const filters = rule.operators.filter((entry) => entry.name === 'excludeFilter');
    if (!filters.length) return false;
    const url = ctx.url.split(/[?#]/)[0];
    let pathname = '';
    try {
      pathname = new URL(ctx.url).pathname;
    } catch {
      /* 非完整 URL 时只按原 URL 匹配 */
    }
    for (const entry of filters) {
      const pattern = resolveValue(entry.value, this.ruleSet.values).trim();
      if (!pattern) continue;
      const target = pattern.startsWith('/') ? pathname : url;
      if (wildcardToRegExp(pattern, false).test(target)) return true;
    }
    return false;
  }

  /**
   * 执行请求阶段操作符。命中规则按优先级从低到高应用，
   * 因此更具体的规则可以覆盖通用规则的设置。
   */
  async applyRequest(ctx: RequestContext): Promise<void> {
    ctx.matchedRules = this.match(ctx.url);
    for (let i = ctx.matchedRules.length - 1; i >= 0; i--) {
      const rule = ctx.matchedRules[i];
      if (this.isExcluded(rule, ctx)) continue;
      for (const entry of rule.operators) {
        const operator = this.operators.get(entry.name);
        if (!operator?.onRequest) continue;
        await operator.onRequest(entry.value, this.api(ctx));
      }
    }
  }

  /** 执行响应阶段操作符（顺序与请求阶段一致） */
  async applyResponse(ctx: RequestContext): Promise<void> {
    for (let i = ctx.matchedRules.length - 1; i >= 0; i--) {
      const rule = ctx.matchedRules[i];
      if (this.isExcluded(rule, ctx)) continue;
      for (const entry of rule.operators) {
        const operator = this.operators.get(entry.name);
        if (!operator?.onResponse) continue;
        await operator.onResponse(entry.value, this.api(ctx));
      }
    }
  }
}
