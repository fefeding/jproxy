/** 项目常量 @module core/constants */

export const PRODUCT_NAME = 'jproxy';
export const DEFAULT_PROXY_PORT = 9981;
export const DEFAULT_MITM_PORT = 9981;
export const DEFAULT_MANAGE_PORT = 9982;
export const DEFAULT_CA_DIR_NAME = '.jproxy';
export const DEFAULT_CONFIG_NAME = 'rules.txt';
export const DEFAULT_VALUES_NAME = 'values.json';

/** 内置操作符列表，供 UI 提示与文档生成 */
export const BUILTIN_OPERATORS = [
  'target',
  'excludeFilter',
  'host',
  'realIp',
  'proxy',
  'method',
  'urlParams',
  'reqHeaders',
  'resHeaders',
  'resCookies',
  'reqBody',
  'resBody',
  'reqReplace',
  'resReplace',
  'statusCode',
  'redirect',
  'cache',
  'disableCache',
  'delay',
  'file',
  'log',
  'script'
] as const;

/** 支持的规则协议（ whistle 兼容前缀） */
export const OPERATOR_SUFFIX = '://';
