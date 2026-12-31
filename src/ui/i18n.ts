/**
 * 轻量国际化（框架无关，console 与 VSCode webview 共用）。
 * 设计参考 template/web 的 vue-i18n 方案：命名空间语言包 + localStorage 持久化 +
 * <html lang> 同步 + 语言 key 一致性。这里用纯 TS 实现，避免给核心库引入 Vue 依赖。
 * @module ui/i18n
 */

export const SUPPORTED_LOCALES = ['zh-CN', 'en-US'] as const;
export type LocaleCode = (typeof SUPPORTED_LOCALES)[number];

export const LOCALE_LABELS: Record<LocaleCode, string> = {
  'zh-CN': '中文',
  'en-US': 'English'
};

export const LOCALE_STORAGE_KEY = 'jproxy-locale';

const zhCN = {
  common: {
    language: '语言',
    theme: '主题',
    light: '浅色',
    dark: '深色',
    system: '系统',
    followSystem: '跟随系统',
    editor: '编辑器',
    followEditor: '跟随编辑器',
    copy: '复制',
    copied: '已复制',
    none: '（无内容）',
    chars: '{{n}} 字符',
    resize: '拖动调整分栏宽度',
    resizeColumn: '拖动调整列宽'
  },
  nav: { overview: '概览', rules: '规则', captures: '抓包', plugins: '插件', docs: '文档' },
  topbar: {
    proxy: '代理',
    proxyOn: '代理 :{{port}}',
    proxyOff: '代理未运行',
    captures: '抓包 {{n}}',
    disconnected: '无法连接',
    startProxy: '启动代理',
    stopProxy: '停止代理',
    installCa: '安装 CA'
  },
  sidebar: { rulesFile: '规则文件', save: '保存', comment: '注释' },
  overview: {
    title: '概览',
    subtitle: '运行状态与快速上手',
    quickStart: '快速上手',
    quickStartCode: '# 1. 信任根证书（HTTPS 抓包）\njproxy ca\n\n# 2. 启动代理\njproxy start\n\n# 3. 设置系统代理（或在浏览器/系统中手动配置 127.0.0.1:9981）\njproxy proxy 127.0.0.1:9981',
    syntax: '规则语法',
    syntaxCode: '# 匹配模式  操作符://值  操作符://值\napi.example.com/v1/*  resHeaders://{"x-mock":"true"}  resBody://{mockJson}\n\n```mockJson\n{"ok":true,"from":"jproxy"}\n```',
    priority: '匹配优先级：<code>exact &gt; wildcard &gt; regexp &gt; path &gt; all</code>。操作符说明见「规则」页右侧速查。',
    stats: { port: '代理端口', managePort: '控制台端口', h2Port: 'h2c 端口', rules: '已加载规则', captures: '抓包记录', pid: '进程 PID' },
    systemProxy: '系统代理',
    systemProxyAddress: '127.0.0.1:9981',
    systemProxyApply: '设置系统代理',
    systemProxyDisable: '关闭系统代理',
    systemProxyHint: '通过管理 API 设置/关闭本机系统代理；不支持的宿主会提示原因。',
    systemProxyApplied: '系统代理已设置',
    systemProxyDisabled: '系统代理已关闭'
  },
  rules: {
    title: '规则',
    subtitle: '编辑后自动校验；保存立即生效',
    save: '保存规则',
    reload: '重新加载',
    autocomplete: '自动补全：',
    confirm: '确认',
    saveHint: '保存：',
    tabIssues: '问题',
    tabOps: '操作符',
    tabValues: '值块',
    tabSimple: '简单配置',
    tabAdvanced: '高级配置',
    simpleHint: '用表单快速配置常用规则；切换到高级配置可编辑完整文本。任意一边的修改都会同步到同一份规则。',
    simpleNoRules: '还没有规则，点下面的按钮添加一条',
    simpleAdd: '添加规则',
    simpleDelete: '删除',
    simpleEnabled: '启用这条规则',
    simpleFile: '响应文件（可选，直接返回文件内容）',
    simpleFilePlaceholder: '~/mock/data.json',
    simpleInvalidJson: 'JSON 格式不正确',
    simpleCollapse: '收起规则',
    simpleExpand: '展开规则',
    simpleRuleLabel: '规则 {{n}}',
    simpleSummaryEmpty: '未填写匹配模式',
    simplePattern: '匹配模式',
    simplePatternPlaceholder: 'api.example.com/v1/*',
    simpleTarget: '目标地址（可直接写裸地址）',
    simpleTargetPlaceholder: '127.0.0.1:8080',
    simpleReqHeaders: '请求头',
    simpleReqHeadersPlaceholder: '{"x-env":"test"} 或 Key: value',
    simpleResHeaders: '响应头',
    simpleResHeadersPlaceholder: '{"x-mock":"true"} 或 Key: value',
    simpleStatusCode: '状态码',
    simpleStatusCodePlaceholder: '200',
    simpleDelay: '延迟（毫秒）',
    simpleDelayPlaceholder: '3000',
    simpleResBody: '响应体',
    simpleResBodyPlaceholder: '文本 / JSON / {valueName}；多行内容会存入值块',
    simpleExtra: '其他操作符',
    simpleExtraPlaceholder: 'method://POST  statusCode://201',
    simpleValues: '值块',
    simpleValuesHint: '被 {name} 引用的内容写在这里，会原样保留到规则文件末尾。',
    noIssues: '没有发现问题，规则看起来很好 ✓',
    issueLine: '第 {{line}} 行',
    error: '错误',
    warning: '警告',
    reqPhase: '请求阶段',
    resPhase: '响应阶段',
    copyExample: '点击复制示例',
    copied: '已复制：{{example}}',
    valuesHint: '值块也可以直接写在规则文件末尾（```name … ```）。这里的键值会与文件中的值块合并，文件优先。',
    errorsUnsaved: '有 {{n}} 个错误，未保存',
    saved: '规则已保存并生效',
    reloaded: '已重新加载',
    valid: '校验通过',
    nErrors: '{{n}} 个错误',
    nWarnings: '{{n}} 个警告'
  },
  captures: {
    title: '抓包',
    subtitle: '点击行查看详情；拖动或 Shift 选多行，右键导出',
    searchPlaceholder: '过滤：URL / 方法 / 状态码 / 命中规则',
    ruleFilter: '按命中规则过滤',
    ruleFilterAll: '全部规则',
    filterByRule: '只看命中',
    filters: '过滤',
    filterHost: '主机',
    filterPath: '路径',
    filterStatus: '状态码',
    filterType: '类型/MIME',
    filterDuration: '耗时ms',
    filterHint: '字段过滤支持 - 取反；耗时可写 >500 / <100，状态码可写 2xx 或 200-299',
    negate: '取反此条件',
    pauseHint: '暂停抓取新请求（服务端生效）',
    pauseHintPaused: '继续抓取新请求（服务端生效）',
    selectedCount: '已选中 {{n}} 条请求',
    exportSelected: '导出选中请求 (HAR)',
    exportJson: '导出当前列表为 JSON',
    exportCsv: '导出当前列表为 CSV',
    exportCurl: '导出当前列表为 cURL 命令',
    aiAnalyze: '引用到 AI 对话分析',
    aiSent: '已发送到 AI 对话',
    clear: '清空',
    clearShortcut: '清空全部抓包记录（Ctrl+X）',
    clearImportedShortcut: '清空当前导入包抓包（Ctrl+X）',
    export: '导出',
    pause: '暂停',
    resume: '继续',
    import: '导入',
    importHint: '导入外部导出的 HAR / jProxy JSON 抓包文件，可多选或拖拽到列表',
    imported: '已导入 {{n}} 条抓包记录{{skippedText}}',
    importSkipped: '，跳过 {{n}} 条',
    importedNone: '没有可导入的有效抓包记录',
    importUnsupported: '当前宿主不支持导入抓包',
    tabAll: '全部',
    tabUnmatched: '未命中规则',
    tabImported: '导入',
    tabImportedHint: '导入的外部抓包（HAR / JSON）',
    groupByRule: '按规则分组',
    groupByRuleOn: '✓ 按规则分组',
    groupByRuleHint: '关闭时只显示「全部」；开启后按命中规则拆分 TAB（含未命中规则）',
    emptyTitle: '还没有抓包记录',
    emptyHint: '把浏览器/系统代理指向 jProxy 端口后访问任意页面',
    emptyImportedTitle: '还没有导入的抓包',
    emptyImportedHint: '点击「导入」选择 HAR / jProxy JSON 文件，或直接拖拽文件到列表',
    thMethod: '方法',
    thStatus: '状态',
    thUrl: 'URL',
    thType: '类型',
    thSize: '大小',
    thTime: '耗时'
  },
  columns: {
    title: '列设置',
    reset: '恢复默认列',
    method: '方法',
    status: '状态',
    url: '请求 URL',
    host: '主机',
    path: '路径',
    target: '目标地址',
    targetHost: '目标主机',
    targetIp: '目标 IP',
    targetPort: '目标端口',
    clientIp: '客户端 IP',
    clientPort: '客户端端口',
    protocol: '协议',
    httpVersion: 'HTTP 版本',
    type: '类型',
    size: '响应大小',
    reqSize: '请求大小',
    time: '总耗时',
    dns: 'DNS',
    connect: '连接耗时',
    firstByte: '首字节',
    rules: '命中规则',
    websocket: 'WebSocket',
    start: '开始时间'
  },
  detail: {
    empty: '选择左侧一条记录查看详情',
    connectHint: 'CONNECT 只用于建立加密隧道，本身没有响应体；隧道内的 HTTPS 请求解密后会作为单独的 GET/POST 记录出现在抓包列表。',
    connectGuideTitle: '查看 HTTPS 请求内容',
    caSettings: '证书 / MITM 设置',
    decryptReady: 'HTTPS 解密已就绪，无需重新安装证书',
    decryptPending: '请展开下方设置完成 HTTPS 解密配置',
    stepMitm: '开启 HTTPS 拦截（MITM）',
    stepCa: '信任 jProxy 根证书',
    stepRetry: '重新发起 HTTPS 请求',
    enabled: '已开启',
    disabled: '未开启',
    enableMitm: '一键开启 MITM',
    installCa: '一键安装并信任 CA',
    reinstallCa: '重新检查 / 信任 CA',
    caTrusted: '已信任',
    caNotTrusted: '未信任',
    downloadCa: '下载 CA 证书',
    copyCommand: '复制安装命令',
    manualSteps: '手动安装步骤',
    caManualNote: 'Windows/macOS 可一键安装到当前用户，无需管理员权限；Linux 需复制命令在终端执行。Firefox 或 Node 等使用自有证书库的客户端，还需在其设置中导入 jProxy 根证书。',
    caResultOk: 'CA 已安装并信任，请重新发起 HTTPS 请求',
    mitmOn: 'MITM 已开启，请重新发起 HTTPS 请求',
    retryHint: '信任证书后重新加载目标页面；若仍提示证书错误，请关闭标签页重试或清除该域名的 HSTS 记录，再按域名查看已解密的请求。',
    viewHostCaptures: '筛选 {{host}} 的抓包',
    tabGeneral: '概要',
    tabPreview: '预览',
    tabRequest: '请求',
    tabResponse: '响应',
    tabRules: '命中规则',
    responseHeaders: '响应头',
    requestHeaders: '请求头',
    showBody: '显示内容（{{size}}）',
    binaryHint: '二进制内容（{{size}}），不支持以文本展示',
    truncated: '内容已截断',
    previewEmpty: '此响应没有正文内容',
    openImage: '新窗口打开',
    download: '下载',
    loading: '加载中…',
    httpVersion: 'HTTP 版本',
    remoteIp: '远端地址',
    dns: 'DNS',
    connect: '连接',
    firstByte: '首字节',
    duration: '总耗时',
    reqSize: '请求体大小',
    resSize: '响应体大小',
    statusMessage: '状态说明',
    error: '错误',
    importSource: '导入来源',
    importFormat: '导入格式',
    importedAt: '导入时间',
    noRules: '没有命中任何规则',
    lineTooltip: '第 {{line}} 行 · 点击定位',
    valueRefs: '引用值块：{{names}}',
    pretty: '格式化',
    raw: '原始',
    noContent: '（无内容）'
  },
  plugins: {
    title: '插件',
    subtitle: '已加载的操作符与脚本钩子',
    emptyTitle: '暂无插件',
    emptyHint: '在插件目录放入 .cjs/.mjs 文件，或运行 jproxy plugin init <name> 生成插件骨架，然后重载插件。',
    custom: '自定义操作符',
    viewType: '视图类型',
    operators: '操作符',
    scripts: '脚本钩子',
    noOperators: '无操作符',
    noScripts: '无脚本钩子',
    assetsNote: '仅展示插件元数据；第三方脚本资源与自定义 CSP 暂不支持加载。',
    reload: '重载插件',
    reloaded: '插件已重新加载',
    guideTitle: '安装与开发',
    guideDesc: '插件目录自动扫描 .cjs/.mjs 文件与含 package.json 的目录；也可在 config.json 的 plugins 中列出 npm 包名或路径。',
    guideDir: '插件目录',
    guideModeAuto: '自动发现',
    guideModeConfigured: '显式配置',
    guideCommands: '常用命令',
    guideExample: '最小插件示例（保存为 <name>.cjs）',
    errorsTitle: '加载失败',
    source: '来源'
  },
  docs: {
    title: '规则文档',
    subtitle: '匹配模式、语法与全部操作符速查',
    openBtn: '查看完整文档',
    quickStart: '快速上手',
    quickIntro: '每行规则由「匹配模式 + 若干操作符」组成，操作符写成 name://value。',
    patternsTitle: '匹配模式',
    priority: '优先级：exact > wildcard > regexp > path > all，同优先级按文件行号。',
    syntaxTitle: '通用语法',
    operatorsTitle: '全部操作符',
    opRequest: '请求阶段',
    opResponse: '响应阶段',
    opBoth: '通用',
    syntax: '语法',
    example: '示例',
    clickCopy: '点击示例可复制',
    patterns: {
      exact: '精确匹配域名',
      wildcard: '通配子域名',
      regexp: '正则匹配完整 URL',
      path: '仅匹配路径',
      all: '匹配所有请求'
    },
    syntaxItems: {
      group: '声明分组，后续规则归属该组',
      disabled: '禁用该行规则',
      valueBlock: '值块开始（文件末尾），可多行；用 {name} 引用',
      combine: '多个操作符可组合使用'
    }
  },
  vscode: {
    statusRunning: '$(radio-tower) jProxy :{{port}}',
    statusStopped: '$(radio-tower) jProxy 已停止',
    runningTooltip: 'jProxy 正在运行（点击打开面板）',
    runningTooltipShared: 'jProxy 正在运行（复用 {{owner}}，点击打开面板）',
    ownerCli: 'CLI',
    ownerVscode: '编辑器扩展',
    stopRequested: '已通知占用实例停止',
    stopSharedCliConfirm: '端口 {{port}} 上的 jProxy 由命令行/Dev 模式启动，并非本扩展创建。确定要停止该进程吗？',
    stopSharedCliAction: '停止该进程',
    installCaConfirm: '将把 {{path}} 中的 CA 证书安装到系统信任存储，仅用于本地 HTTPS 解密。继续吗？',
    installCaConfirmAction: '安装并信任',
    stoppedTooltip: 'jProxy 未运行（点击打开面板）',
    startFailed: 'jProxy 启动失败：{{message}}',
    portFallback: '端口 {{requested}} 已被占用，jProxy 已改用端口 {{port}}（请将系统/浏览器代理指向该端口）',
    rulesNotSaved: '规则存在错误，未保存',
    rulesMigrated: '已将旧工作区规则迁移到 {{to}}（原文件保留）：{{from}}',
    bundleMissing: 'jProxy webview bundle 缺失，请先运行 npm run compile',
    statusRunningLabel: 'jProxy 正在运行 · {{port}}',
    statusStoppedLabel: 'jProxy 未运行'
  }
};

const enUS: typeof zhCN = {
  common: {
    language: 'Language',
    theme: 'Theme',
    light: 'Light',
    dark: 'Dark',
    system: 'System',
    followSystem: 'Follow system',
    editor: 'Editor',
    followEditor: 'Follow editor',
    copy: 'Copy',
    copied: 'Copied',
    none: '(empty)',
    chars: '{{n}} chars',
    resize: 'Drag to resize panes',
    resizeColumn: 'Drag to resize column'
  },
  nav: { overview: 'Overview', rules: 'Rules', captures: 'Captures', plugins: 'Plugins', docs: 'Docs' },
  topbar: {
    proxy: 'Proxy',
    proxyOn: 'Proxy :{{port}}',
    proxyOff: 'Proxy stopped',
    captures: 'Captures {{n}}',
    disconnected: 'Disconnected',
    startProxy: 'Start proxy',
    stopProxy: 'Stop proxy',
    installCa: 'Install CA'
  },
  sidebar: { rulesFile: 'Rules file', save: 'Save', comment: 'Comment' },
  overview: {
    title: 'Overview',
    subtitle: 'Status and quick start',
    quickStart: 'Quick start',
    quickStartCode: '# 1. Trust the root CA (HTTPS capture)\njproxy ca\n\n# 2. Start the proxy\njproxy start\n\n# 3. Set the system proxy (or configure 127.0.0.1:9981 manually)\njproxy proxy 127.0.0.1:9981',
    syntax: 'Rule syntax',
    syntaxCode: '# pattern  operator://value  operator://value\napi.example.com/v1/*  resHeaders://{"x-mock":"true"}  resBody://{mockJson}\n\n```mockJson\n{"ok":true,"from":"jproxy"}\n```',
    priority: 'Match priority: <code>exact &gt; wildcard &gt; regexp &gt; path &gt; all</code>. See the operator cheat sheet on the Rules page.',
    stats: { port: 'Proxy port', managePort: 'Console port', h2Port: 'h2c port', rules: 'Rules loaded', captures: 'Captures', pid: 'Process PID' },
    systemProxy: 'System proxy',
    systemProxyAddress: '127.0.0.1:9981',
    systemProxyApply: 'Set system proxy',
    systemProxyDisable: 'Disable system proxy',
    systemProxyHint: 'Set/unset the local system proxy through the management API; unsupported hosts explain why.',
    systemProxyApplied: 'System proxy enabled',
    systemProxyDisabled: 'System proxy disabled'
  },
  rules: {
    title: 'Rules',
    subtitle: 'Validated as you type; changes apply on save',
    save: 'Save rules',
    reload: 'Reload',
    autocomplete: 'Autocomplete:',
    confirm: 'Confirm',
    saveHint: 'Save:',
    tabIssues: 'Issues',
    tabOps: 'Operators',
    tabValues: 'Values',
    tabSimple: 'Simple',
    tabAdvanced: 'Advanced',
    simpleHint: 'Configure common rules with forms; switch to Advanced for the full rule text. Edits in either tab stay in sync.',
    simpleNoRules: 'No rules yet — add one below',
    simpleAdd: 'Add rule',
    simpleDelete: 'Delete',
    simpleEnabled: 'Enable this rule',
    simpleFile: 'Response file (optional, returns file content directly)',
    simpleFilePlaceholder: '~/mock/data.json',
    simpleInvalidJson: 'Invalid JSON',
    simpleCollapse: 'Collapse rule',
    simpleExpand: 'Expand rule',
    simpleRuleLabel: 'Rule {{n}}',
    simpleSummaryEmpty: 'No match pattern',
    simplePattern: 'Match pattern',
    simplePatternPlaceholder: 'api.example.com/v1/*',
    simpleTarget: 'Target (bare address is fine)',
    simpleTargetPlaceholder: '127.0.0.1:8080',
    simpleReqHeaders: 'Request headers',
    simpleReqHeadersPlaceholder: '{"x-env":"test"} or Key: value',
    simpleResHeaders: 'Response headers',
    simpleResHeadersPlaceholder: '{"x-mock":"true"} or Key: value',
    simpleStatusCode: 'Status code',
    simpleStatusCodePlaceholder: '200',
    simpleDelay: 'Delay (ms)',
    simpleDelayPlaceholder: '3000',
    simpleResBody: 'Response body',
    simpleResBodyPlaceholder: 'text / JSON / {valueName}; multi-line content is saved to a value block',
    simpleExtra: 'Other operators',
    simpleExtraPlaceholder: 'method://POST  statusCode://201',
    simpleValues: 'Value blocks',
    simpleValuesHint: 'Content referenced by {name} goes here and is kept at the end of the rules file.',
    noIssues: 'No issues found, rules look good ✓',
    issueLine: 'Line {{line}}',
    error: 'Error',
    warning: 'Warning',
    reqPhase: 'Request phase',
    resPhase: 'Response phase',
    copyExample: 'Click to copy example',
    copied: 'Copied: {{example}}',
    valuesHint: 'Value blocks can also be appended to the rules file (```name … ```). Values here are merged with file blocks; file blocks win.',
    errorsUnsaved: '{{n}} errors, not saved',
    saved: 'Rules saved and applied',
    reloaded: 'Reloaded',
    valid: 'Validation passed',
    nErrors: '{{n}} errors',
    nWarnings: '{{n}} warnings'
  },
  captures: {
    title: 'Captures',
    subtitle: 'Click a row for details; drag or Shift-select rows, right-click to export',
    searchPlaceholder: 'Filter: URL / method / status / matched rule',
    ruleFilter: 'Filter by matched rule',
    ruleFilterAll: 'All rules',
    filterByRule: 'Only hits',
    filters: 'Filters',
    filterHost: 'Host',
    filterPath: 'Path',
    filterStatus: 'Status',
    filterType: 'Type/MIME',
    filterDuration: 'Duration ms',
    filterHint: 'Prefix a field with - to negate; duration accepts >500 / <100, status accepts 2xx or 200-299',
    negate: 'Negate this filter',
    pauseHint: 'Pause recording new captures (server-side)',
    pauseHintPaused: 'Resume recording new captures (server-side)',
    selectedCount: '{{n}} request(s) selected',
    exportSelected: 'Export selected (HAR)',
    exportJson: 'Export current list as JSON',
    exportCsv: 'Export current list as CSV',
    exportCurl: 'Export current list as cURL commands',
    aiAnalyze: 'Send to AI chat for analysis',
    aiSent: 'Sent to AI chat',
    clear: 'Clear',
    clearShortcut: 'Clear all captures (Ctrl+X)',
    clearImportedShortcut: 'Clear captures of current imported package (Ctrl+X)',
    export: 'Export',
    pause: 'Pause',
    resume: 'Resume',
    import: 'Import',
    importHint: 'Import external HAR / jProxy JSON capture files; multi-select or drop onto the list',
    imported: '{{n}} capture(s) imported{{skippedText}}',
    importSkipped: ', {{n}} skipped',
    importedNone: 'No valid capture records found in the file',
    importUnsupported: 'Import is not supported by the current host',
    tabAll: 'All',
    tabUnmatched: 'Unmatched',
    tabImported: 'Imported',
    tabImportedHint: 'Imported external captures (HAR / JSON)',
    groupByRule: 'Group by rule',
    groupByRuleOn: '✓ Group by rule',
    groupByRuleHint: 'Off shows only All; on splits captures into tabs by matched rule (including unmatched)',
    emptyTitle: 'No captures yet',
    emptyHint: 'Point your browser/system proxy at the jProxy port, then visit any page',
    emptyImportedTitle: 'No imported captures yet',
    emptyImportedHint: 'Click Import to pick HAR / jProxy JSON files, or drop files onto the list',
    thMethod: 'Method',
    thStatus: 'Status',
    thUrl: 'URL',
    thType: 'Type',
    thSize: 'Size',
    thTime: 'Time'
  },
  columns: {
    title: 'Columns',
    reset: 'Reset to default',
    method: 'Method',
    status: 'Status',
    url: 'Request URL',
    host: 'Host',
    path: 'Path',
    target: 'Target URL',
    targetHost: 'Target host',
    targetIp: 'Target IP',
    targetPort: 'Target port',
    clientIp: 'Client IP',
    clientPort: 'Client port',
    protocol: 'Scheme',
    httpVersion: 'HTTP version',
    type: 'Type',
    size: 'Response size',
    reqSize: 'Request size',
    time: 'Duration',
    dns: 'DNS',
    connect: 'Connect',
    firstByte: 'First byte',
    rules: 'Matched rules',
    websocket: 'WebSocket',
    start: 'Started at'
  },
  detail: {
    empty: 'Select a capture on the left to see details',
    connectHint: 'CONNECT only establishes an encrypted tunnel and has no response body. Once HTTPS is decrypted, requests inside the tunnel appear as separate GET/POST entries.',
    connectGuideTitle: 'Inspect HTTPS request content',
    caSettings: 'Certificate / MITM settings',
    decryptReady: 'HTTPS decryption is ready; no need to reinstall the CA',
    decryptPending: 'Open the settings below to finish HTTPS decryption setup',
    stepMitm: 'Enable HTTPS interception (MITM)',
    stepCa: 'Trust the jProxy root CA',
    stepRetry: 'Re-send the HTTPS request',
    enabled: 'Enabled',
    disabled: 'Disabled',
    enableMitm: 'Enable MITM now',
    installCa: 'Install & trust CA now',
    reinstallCa: 'Re-check / trust CA',
    caTrusted: 'Trusted',
    caNotTrusted: 'Not trusted',
    downloadCa: 'Download CA certificate',
    copyCommand: 'Copy install command',
    manualSteps: 'Manual installation steps',
    caManualNote: 'Windows/macOS install into the current user store without admin rights; on Linux copy the command into a terminal. Clients with their own trust store (Firefox, Node) also need the jProxy root CA imported.',
    caResultOk: 'CA installed and trusted. Please re-send the HTTPS request',
    mitmOn: 'MITM is enabled. Please re-send the HTTPS request',
    retryHint: 'Reload the target page after trusting the CA. If certificate errors persist, close the tab and retry or clear HSTS for the domain, then filter captures by host.',
    viewHostCaptures: 'Filter captures for {{host}}',
    tabGeneral: 'General',
    tabPreview: 'Preview',
    tabRequest: 'Request',
    tabResponse: 'Response',
    tabRules: 'Matched rules',
    responseHeaders: 'Response Headers',
    requestHeaders: 'Request Headers',
    showBody: 'Show content ({{size}})',
    binaryHint: 'Binary content ({{size}}); cannot be displayed as text',
    truncated: 'Content truncated',
    previewEmpty: 'This response has no body content',
    openImage: 'Open in new tab',
    download: 'Download',
    loading: 'Loading…',
    httpVersion: 'HTTP version',
    remoteIp: 'Remote address',
    dns: 'DNS',
    connect: 'Connect',
    firstByte: 'First byte',
    duration: 'Total time',
    reqSize: 'Request size',
    resSize: 'Response size',
    statusMessage: 'Status text',
    error: 'Error',
    importSource: 'Import source',
    importFormat: 'Import format',
    importedAt: 'Imported at',
    noRules: 'No rules matched',
    lineTooltip: 'Line {{line}} · click to jump',
    valueRefs: 'Value blocks: {{names}}',
    pretty: 'Pretty',
    raw: 'Raw',
    noContent: '(no content)'
  },
  plugins: {
    title: 'Plugins',
    subtitle: 'Loaded operators and script hooks',
    emptyTitle: 'No plugins',
    emptyHint: 'Drop a .cjs/.mjs file into the plugins directory or run "jproxy plugin init <name>", then reload plugins.',
    custom: 'Custom operators',
    viewType: 'View type',
    operators: 'Operators',
    scripts: 'Script hooks',
    noOperators: 'No operators',
    noScripts: 'No script hooks',
    assetsNote: 'Metadata only; third-party script assets and custom CSP loading are not supported yet.',
    reload: 'Reload plugins',
    reloaded: 'Plugins reloaded',
    guideTitle: 'Install & develop',
    guideDesc: 'The plugins directory is scanned for .cjs/.mjs files and directories with package.json. You can also list npm packages or paths in config.json "plugins".',
    guideDir: 'Plugins directory',
    guideModeAuto: 'Auto-discover',
    guideModeConfigured: 'Configured',
    guideCommands: 'Commands',
    guideExample: 'Minimal plugin (save as <name>.cjs)',
    errorsTitle: 'Load errors',
    source: 'Source'
  },
  docs: {
    title: 'Rule documentation',
    subtitle: 'Match patterns, syntax and all operators',
    openBtn: 'Open full docs',
    quickStart: 'Quick start',
    quickIntro: 'Each rule is "pattern + operators"; write operators as name://value.',
    patternsTitle: 'Match patterns',
    priority: 'Priority: exact > wildcard > regexp > path > all; same priority follows file order.',
    syntaxTitle: 'General syntax',
    operatorsTitle: 'All operators',
    opRequest: 'Request phase',
    opResponse: 'Response phase',
    opBoth: 'General',
    syntax: 'Syntax',
    example: 'Example',
    clickCopy: 'Click an example to copy',
    patterns: {
      exact: 'Exact host match',
      wildcard: 'Wildcard subdomains',
      regexp: 'Regex against full URL',
      path: 'Path only',
      all: 'Match every request'
    },
    syntaxItems: {
      group: 'Declare a group; following rules belong to it',
      disabled: 'Disable this rule line',
      valueBlock: 'Value block start (at file end), multiline; reference with {name}',
      combine: 'Multiple operators can be combined'
    }
  },
  vscode: {
    statusRunning: '$(radio-tower) jProxy :{{port}}',
    statusStopped: '$(radio-tower) jProxy stopped',
    runningTooltip: 'jProxy is running (click to open panel)',
    runningTooltipShared: 'jProxy is running (attached to {{owner}}, click to open)',
    ownerCli: 'CLI',
    ownerVscode: 'editor extension',
    stopRequested: 'Stop requested from the owning instance',
    stopSharedCliConfirm: 'The jProxy instance on port {{port}} was started by the CLI/Dev mode, not this extension. Stop that process?',
    stopSharedCliAction: 'Stop process',
    installCaConfirm: 'This installs the CA certificate from {{path}} into the system trust store for local HTTPS decryption only. Continue?',
    installCaConfirmAction: 'Install and trust',
    stoppedTooltip: 'jProxy is stopped (click to open panel)',
    startFailed: 'Failed to start jProxy: {{message}}',
    portFallback: 'Port {{requested}} is occupied; jProxy is using {{port}} instead (point your system/browser proxy to this port)',
    rulesNotSaved: 'Rules contain errors and were not saved',
    rulesMigrated: 'Migrated legacy workspace rules to {{to}} (original kept): {{from}}',
    bundleMissing: 'jProxy webview bundle is missing; run npm run compile first',
    statusRunningLabel: 'jProxy running · {{port}}',
    statusStoppedLabel: 'jProxy stopped'
  }
};

export const messages: Record<LocaleCode, typeof zhCN> = { 'zh-CN': zhCN, 'en-US': enUS };

export type TranslateParams = Record<string, string | number>;

function readStoredLocale(): LocaleCode | undefined {
  try {
    if (typeof localStorage === 'undefined') return undefined;
    const saved = localStorage.getItem(LOCALE_STORAGE_KEY);
    if (saved && (SUPPORTED_LOCALES as readonly string[]).includes(saved)) return saved as LocaleCode;
  } catch {
    /* storage may be disabled */
  }
  return undefined;
}

/** 按系统语言推断：中文 → zh-CN，英文 → en-US，其他回退 zh-CN */
export function detectLocaleFromSystem(): LocaleCode {
  try {
    const language = typeof navigator !== 'undefined' ? navigator.language : '';
    if (language) {
      if (language.toLowerCase().startsWith('zh')) return 'zh-CN';
      if (language.toLowerCase().startsWith('en')) return 'en-US';
    }
  } catch {
    /* ignore */
  }
  return 'zh-CN';
}

function detectLocale(): LocaleCode {
  const saved = readStoredLocale();
  return saved || detectLocaleFromSystem();
}

let currentLocale: LocaleCode = detectLocale();
const listeners = new Set<() => void>();

function syncDocument(): void {
  try {
    if (typeof document !== 'undefined') document.documentElement.lang = currentLocale;
  } catch {
    /* ignore */
  }
}
syncDocument();

export function getLocale(): LocaleCode {
  return currentLocale;
}

function lookup(pack: typeof zhCN, key: string): string | undefined {
  let value: unknown = pack;
  for (const part of key.split('.')) {
    if (value === null || typeof value !== 'object') return undefined;
    value = (value as Record<string, unknown>)[part];
  }
  return typeof value === 'string' ? value : undefined;
}

/** 翻译；支持 {{name}} 插值，缺失 key 回退中文再回退 key 本身 */
export function t(key: string, params?: TranslateParams): string {
  const raw = lookup(messages[currentLocale], key) ?? lookup(messages['zh-CN'], key) ?? key;
  if (!params) return raw;
  return raw.replace(/\{\{(\w+)\}\}/g, (full, name: string) =>
    params[name] === undefined ? full : String(params[name])
  );
}

export function setLocale(next: LocaleCode): void {
  setLocaleCore(next, true);
}

/** 供 UI 切换按钮使用：中英文之间切换 */
export function toggleLocale(): LocaleCode {
  setLocale(currentLocale === 'zh-CN' ? 'en-US' : 'zh-CN');
  return currentLocale;
}

export function subscribeLocale(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** 用户曾手动选择过语言？（localStorage 有值即为显式选择，此时不再跟随系统） */
export function hasExplicitLocale(): boolean {
  return readStoredLocale() !== undefined;
}

/** 系统语言变化时：仅当用户未手动选择过才跟随（返回清理函数） */
export function watchSystemLocale(): () => void {
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return () => undefined;
  const handler = () => {
    if (hasExplicitLocale()) return;
    const next = detectLocaleFromSystem();
    if (next !== currentLocale) setLocaleCore(next, false);
  };
  window.addEventListener('languagechange', handler);
  return () => window.removeEventListener('languagechange', handler);
}

/** 内部：切换语言，可选是否写入 localStorage（跟随系统时不写） */
function setLocaleCore(next: LocaleCode, persist: boolean): void {
  if (!(SUPPORTED_LOCALES as readonly string[]).includes(next) || next === currentLocale) return;
  currentLocale = next;
  if (persist) {
    try {
      if (typeof localStorage !== 'undefined') localStorage.setItem(LOCALE_STORAGE_KEY, next);
    } catch {
      /* ignore */
    }
  }
  syncDocument();
  for (const listener of listeners) listener();
}

/** 首屏语言脚本：在 bundle 执行前同步 <html lang>，默认跟随系统语言 */
export function localeBootstrapScript(): string {
  return `(function(){try{var r=document.documentElement;var l=localStorage.getItem('${LOCALE_STORAGE_KEY}');if(l!=='zh-CN'&&l!=='en-US'){var n=(navigator.language||'').toLowerCase();l=n.indexOf('zh')===0?'zh-CN':(n.indexOf('en')===0?'en-US':'zh-CN');}r.lang=l;}catch(e){}})();`;
}

/** 供测试使用：仅重置内存状态，不写 localStorage */
export function resetLocaleForTest(locale: LocaleCode = 'zh-CN'): void {
  currentLocale = locale;
  syncDocument();
}
