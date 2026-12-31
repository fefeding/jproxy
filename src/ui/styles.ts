/**
 * 控制台与 VSCode webview 共用的样式。
 * 通过 CSS 变量适配明暗主题：控制台默认深色，webview 映射到 VSCode 变量。
 * @module ui/styles
 */

export const editorStyles = String.raw`
.rule-editor{position:relative;display:flex;height:100%;min-height:320px;border:1px solid var(--jp-border);border-radius:8px;background:var(--jp-editor-bg);overflow:hidden;font:13px/22px var(--jp-mono)}
.re-gutter{flex:none;width:52px;background:var(--jp-gutter-bg);border-right:1px solid var(--jp-border);color:var(--jp-muted);text-align:right;user-select:none;overflow:hidden;position:relative;z-index:2}
.re-gutter-inner{padding:10px 0;will-change:transform}
.re-gutter .re-line{padding:0 10px 0 6px;height:22px;white-space:nowrap;font-size:11.5px;line-height:22px;position:relative}
.re-gutter .re-dot{display:inline-block;width:6px;height:6px;border-radius:50%;margin-left:4px;vertical-align:middle}
.re-gutter .re-dot.error{background:var(--jp-danger)}.re-gutter .re-dot.warning{background:var(--jp-warning)}
.re-gutter .re-line-error,.re-gutter .re-line-warning{cursor:pointer;color:var(--jp-fg)}
.re-scroller{position:relative;flex:1;min-width:0;overflow:hidden}
.re-highlight,.re-input{position:absolute;inset:0;margin:0;padding:10px 14px;font:inherit;line-height:22px;white-space:pre;word-wrap:normal;tab-size:2;border:0}
.re-highlight{color:var(--jp-fg);pointer-events:none;z-index:1;overflow:visible;min-width:100%;min-height:100%;will-change:transform}
.re-input{color:transparent;caret-color:var(--jp-caret);background:transparent;resize:none;outline:none;z-index:3;overflow:auto;-webkit-text-fill-color:transparent}
.re-input::selection{background:var(--jp-selection);color:transparent}
.hl-line{min-height:22px;height:22px}
.hl-line.line-error{box-shadow:inset 3px 0 0 var(--jp-danger)}
.hl-line.line-warning{box-shadow:inset 3px 0 0 var(--jp-warning)}
.hl-value-open{background:rgba(124,77,255,.08)}
.hl-value-body{color:var(--jp-value-block);background:rgba(124,77,255,.05)}
.tk-comment{color:var(--jp-comment);font-style:italic}
.tk-group{color:var(--jp-group);font-weight:600}
.tk-disabled{color:var(--jp-danger);font-weight:700}
.tk-pattern{color:var(--jp-pattern)}
.tk-wildcard{color:var(--jp-wildcard)}
.tk-regex{color:var(--jp-regex)}
.tk-operator{color:var(--jp-operator);font-weight:600}
.tk-operatorSep{color:var(--jp-operator);opacity:.55}
.tk-value{color:var(--jp-value)}
.tk-ref{color:var(--jp-ref);background:rgba(250,204,21,.12);border-radius:3px}
.tk-valueBlock{color:var(--jp-value-block);font-weight:600}
.re-tooltip{position:absolute;left:60px;max-width:420px;padding:6px 10px;border:1px solid var(--jp-border);border-radius:6px;background:var(--jp-tooltip-bg);color:var(--jp-tooltip-fg);font:12px/18px var(--jp-ui);white-space:pre-wrap;z-index:6;pointer-events:none;box-shadow:0 6px 20px rgba(0,0,0,.18)}
.re-completion{position:absolute;min-width:260px;max-height:240px;overflow:auto;border:1px solid var(--jp-border);border-radius:8px;background:var(--jp-panel);box-shadow:0 10px 30px rgba(0,0,0,.4);z-index:7;padding:4px}
.re-completion-item{display:flex;gap:10px;align-items:baseline;padding:5px 10px;border-radius:5px;cursor:pointer;font:12.5px/18px var(--jp-ui)}
.re-completion-item.active{background:var(--jp-accent-soft)}
.re-completion-name{color:var(--jp-operator);font-weight:600;font-family:var(--jp-mono)}
.re-completion-detail{color:var(--jp-muted);font-size:11.5px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.hidden{display:none!important}
`;

export const consoleStyles = String.raw`
:root{--jp-bg:#0b0f17;--jp-panel:#111725;--jp-panel-2:#161d2d;--jp-border:#1f2a3d;--jp-fg:#e6edf3;--jp-muted:#8b98a9;--jp-accent:#3b82f6;--jp-accent-soft:rgba(59,130,246,.18);--jp-success:#16a34a;--jp-warning:#d97706;--jp-danger:#ef4444;--jp-info:#60a5fa;--jp-mono:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;--jp-ui:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;--jp-editor-bg:#0d1320;--jp-gutter-bg:#0f1522;--jp-caret:#e6edf3;--jp-selection:rgba(59,130,246,.35);--jp-comment:#6b7a90;--jp-group:#9333ea;--jp-pattern:#0284c7;--jp-wildcard:#0891b2;--jp-regex:#d97706;--jp-operator:#4f46e5;--jp-value:#d8dee9;--jp-ref:#b45309;--jp-value-block:#9333ea;--jp-code-bg:rgba(124,77,255,.12);--jp-code-border:rgba(124,77,255,.24);--jp-code-fg:#a78bfa;--jp-method-get:#34d399;--jp-method-post:#60a5fa;--jp-method-put:#fbbf24;--jp-method-delete:#f87171;--jp-method-connect:#c084fc;--jp-tooltip-bg:#1f2a3d;--jp-tooltip-fg:#e6edf3}
/* 浅色主题：只覆盖颜色令牌，布局与深色共用 */
:root[data-theme='light']{--jp-bg:#f5f7fb;--jp-panel:#ffffff;--jp-panel-2:#f1f4f9;--jp-border:#dfe5ef;--jp-fg:#1f2937;--jp-muted:#64748b;--jp-accent:#2563eb;--jp-accent-soft:rgba(37,99,235,.10);--jp-success:#16a34a;--jp-warning:#b45309;--jp-danger:#dc2626;--jp-info:#1d4ed8;--jp-editor-bg:#ffffff;--jp-gutter-bg:#f8fafc;--jp-caret:#1f2937;--jp-selection:rgba(37,99,235,.18);--jp-comment:#64748b;--jp-group:#9333ea;--jp-pattern:#0369a1;--jp-wildcard:#0e7490;--jp-regex:#b45309;--jp-operator:#4338ca;--jp-value:#334155;--jp-ref:#b45309;--jp-value-block:#7c3aed;--jp-code-bg:rgba(67,56,202,.10);--jp-code-border:rgba(67,56,202,.18);--jp-code-fg:#3730a3;--jp-method-get:#047857;--jp-method-post:#1d4ed8;--jp-method-put:#b45309;--jp-method-delete:#b91c1c;--jp-method-connect:#7c3aed;--jp-tooltip-bg:#ffffff;--jp-tooltip-fg:#1f2937}
*{box-sizing:border-box}
html,body{height:100%}
body{margin:0;background:var(--jp-bg);color:var(--jp-fg);font:13px/1.5 var(--jp-ui)}
button,input,select{font:inherit;color:inherit}
a{color:var(--jp-accent)}
.app{display:grid;grid-template-columns:220px 1fr;grid-template-rows:52px 1fr;height:100vh}
.topbar{grid-column:1/-1;display:flex;align-items:center;gap:14px;padding:0 18px;background:var(--jp-panel);border-bottom:1px solid var(--jp-border)}
.brand{display:flex;align-items:center;gap:10px;font-weight:700;font-size:15px}
.brand-logo{width:26px;height:26px;border-radius:7px;background:linear-gradient(135deg,#3b82f6,#8b5cf6);display:grid;place-items:center;color:#fff;font-size:13px;font-weight:800}
.brand small{color:var(--jp-muted);font-weight:400;font-size:12px}
.topbar .spacer{flex:1}
.pill{display:inline-flex;align-items:center;gap:6px;padding:3px 10px;border-radius:999px;background:var(--jp-panel-2);border:1px solid var(--jp-border);font-size:12px;color:var(--jp-muted)}
.pill .dot{width:7px;height:7px;border-radius:50%;background:var(--jp-muted)}
.pill.on .dot{background:var(--jp-success);box-shadow:0 0 8px var(--jp-success)}
.sidebar{background:var(--jp-panel);border-right:1px solid var(--jp-border);padding:12px 10px;display:flex;flex-direction:column;gap:2px}
.sidebar a{display:flex;align-items:center;gap:10px;padding:9px 12px;border-radius:7px;color:var(--jp-muted);text-decoration:none;cursor:pointer;font-weight:500}
.sidebar a:hover{background:var(--jp-panel-2);color:var(--jp-fg)}
.sidebar a.active{background:var(--jp-accent-soft);color:var(--jp-fg)}
.sidebar a .ico{width:18px;text-align:center;opacity:.85}
.sidebar .section{margin:14px 12px 4px;font-size:11px;text-transform:uppercase;letter-spacing:.06em;color:var(--jp-muted)}
.sidebar .foot{margin-top:auto;padding:10px 12px;font-size:11.5px;color:var(--jp-muted);line-height:1.6}
.sidebar .foot code{display:block;margin-top:2px;font-family:var(--jp-mono);color:var(--jp-fg);font-size:11px;overflow-wrap:anywhere;word-break:break-all}
.main{overflow:auto;display:flex;flex-direction:column}
.view{display:none;flex:1;min-height:0;flex-direction:column}
.view.active{display:flex}
.view-head{display:flex;align-items:center;gap:12px;padding:14px 20px;border-bottom:1px solid var(--jp-border);background:var(--jp-panel)}
.view-head h1{margin:0;font-size:15px;font-weight:600}
.view-head .sub{color:var(--jp-muted);font-size:12px}
.view-head .spacer{flex:1}
.view-head.compact-head{padding:8px 20px;gap:10px}
.view-head.compact-head h1{margin-right:6px}
.btn.active{border-color:var(--jp-accent);background:var(--jp-accent-soft);color:var(--jp-accent)}
.view-body{flex:1;min-height:0;display:flex;overflow:hidden}
.btn{display:inline-flex;align-items:center;gap:6px;padding:6px 12px;border-radius:7px;border:1px solid var(--jp-border);background:var(--jp-panel-2);color:var(--jp-fg);cursor:pointer;font-size:12.5px;font-weight:500;white-space:nowrap}
.btn:hover{border-color:var(--jp-accent)}
.btn:disabled{opacity:.45;cursor:not-allowed}
.btn.primary{background:var(--jp-accent);border-color:var(--jp-accent);color:#fff}
.btn.primary:hover{filter:brightness(1.1)}
.btn.danger{color:var(--jp-danger);border-color:rgba(239,68,68,.4)}
.btn.sm{padding:3px 9px;font-size:12px}
.btn.icon{padding:6px 8px}
.top-tool{padding:4px 10px;font-size:12px;min-width:64px;justify-content:center}
:root[data-theme='light'] .hl-value-open{background:rgba(124,77,255,.06)}
:root[data-theme='light'] .hl-value-body{background:rgba(124,77,255,.04)}
:root[data-theme='light'] .tk-ref{background:rgba(245,158,11,.16)}
input.field,select.field{padding:6px 10px;border-radius:7px;border:1px solid var(--jp-border);background:var(--jp-editor-bg);color:var(--jp-fg);outline:none;min-width:0}
input.field:focus{border-color:var(--jp-accent)}
.search{position:relative}
.search input{padding-left:30px;width:260px}
.search .ico{position:absolute;left:9px;top:50%;transform:translateY(-50%);color:var(--jp-muted);font-size:12px}
/* 可拖动分栏 */
.splitter{position:relative;flex:0 0 6px;min-width:6px;cursor:col-resize;background:var(--jp-border);touch-action:none}
.splitter::after{content:'';position:absolute;inset:0 -3px}
.splitter:hover,.splitter.dragging{background:var(--jp-accent)}
/* 规则页 */
.rules-layout{flex:1;min-height:0;display:grid;grid-template-columns:1fr 340px}
.rules-main{display:flex;flex-direction:column;min-width:0;min-height:0}
.rules-main .rule-editor{flex:1;border:0;border-radius:0}
.rules-status{display:flex;align-items:center;gap:14px;padding:6px 14px;background:var(--jp-panel);border-top:1px solid var(--jp-border);font-size:12px;color:var(--jp-muted)}
.rules-status .ok{color:var(--jp-success)}.rules-status .err{color:var(--jp-danger)}.rules-status .warn{color:var(--jp-warning)}
.rules-status kbd{font-family:var(--jp-mono);font-size:11px;padding:1px 5px;border:1px solid var(--jp-border);border-radius:4px;background:var(--jp-panel-2)}
.rules-side{display:flex;flex-direction:column;min-height:0;background:var(--jp-panel)}
.side-tabs{display:flex;border-bottom:1px solid var(--jp-border)}
.side-tabs button{flex:1;padding:9px;background:none;border:0;border-bottom:2px solid transparent;color:var(--jp-muted);cursor:pointer;font-size:12.5px;font-weight:500}
.side-tabs button.active{color:var(--jp-fg);border-bottom-color:var(--jp-accent)}
.side-panel{flex:1;min-height:0;overflow:auto;padding:12px}
.issue{padding:8px 10px;border-radius:7px;background:var(--jp-panel-2);margin-bottom:8px;cursor:pointer;border-left:3px solid var(--jp-warning);font-size:12.5px}
.issue.error{border-left-color:var(--jp-danger)}
.issue .meta{color:var(--jp-muted);font-size:11px;font-family:var(--jp-mono)}
.issue .msg{margin-top:2px}
.issue-empty{color:var(--jp-muted);text-align:center;padding:30px 10px;font-size:12.5px}
.op-group{margin-bottom:14px}
.op-group h3{margin:0 0 6px;font-size:11px;text-transform:uppercase;letter-spacing:.06em;color:var(--jp-muted)}
.op-card{padding:8px 10px;border-radius:7px;background:var(--jp-panel-2);margin-bottom:6px;cursor:copy}
.op-card:hover{background:var(--jp-accent-soft)}
.op-card code{display:inline-block;padding:1px 6px;border:1px solid var(--jp-code-border);border-radius:4px;background:var(--jp-code-bg);color:var(--jp-code-fg);font-family:var(--jp-mono);font-weight:600;font-size:12.5px}
.op-card .desc{color:var(--jp-muted);font-size:12px;margin-top:2px}
.op-card .ex{font-family:var(--jp-mono);font-size:11.5px;color:var(--jp-value);margin-top:3px;white-space:pre-wrap;word-break:break-all}
.values-area{padding:12px}
.values-area textarea{width:100%;min-height:320px;padding:10px;border-radius:7px;border:1px solid var(--jp-border);background:var(--jp-editor-bg);color:var(--jp-fg);font:12.5px/20px var(--jp-mono);resize:vertical;outline:none}
/* 规则简单配置 */
.rule-tabs{display:flex;gap:6px;padding:8px 12px 0;border-bottom:1px solid var(--jp-border);background:var(--jp-panel)}
.rule-tabs button{padding:6px 14px;background:none;border:1px solid transparent;border-bottom:2px solid transparent;border-radius:6px 6px 0 0;color:var(--jp-muted);cursor:pointer;font-size:12.5px;font-weight:500}
.rule-tabs button.active{color:var(--jp-fg);border-bottom-color:var(--jp-accent);background:var(--jp-panel-2)}
.simple-host{flex:1;min-height:0;overflow:auto;padding:14px}
.simple-hint{margin:0 0 12px;color:var(--jp-muted);font-size:12.5px;line-height:1.6}
.simple-list{display:flex;flex-direction:column;gap:10px;margin-bottom:10px}
.simple-row{border:1px solid var(--jp-border);border-radius:9px;background:var(--jp-panel-2);padding:10px}
.simple-row-head{display:flex;align-items:center;gap:8px;margin-bottom:8px;font-size:12px;color:var(--jp-muted);cursor:pointer}
.simple-row-head .spacer{flex:1}
.simple-index{font-family:var(--jp-mono);font-weight:600;color:var(--jp-fg);white-space:nowrap}
.simple-toggle{border:0;background:none;color:var(--jp-muted);cursor:pointer;font-size:13px;line-height:1;padding:2px 4px;border-radius:4px}
.simple-toggle:hover{color:var(--jp-fg);background:var(--jp-accent-soft)}
.simple-summary{display:none;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-family:var(--jp-mono);font-size:11.5px;color:var(--jp-muted)}
.simple-row.collapsed .simple-row-head{margin-bottom:0}
.simple-row.collapsed .simple-row-head .spacer{display:none}
.simple-row.collapsed .simple-summary{display:block;flex:1}
.simple-row.collapsed .simple-grid{display:none}
.simple-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px}
.simple-field{display:flex;flex-direction:column;gap:4px;min-width:0}
.simple-field.wide{grid-column:1/-1}
.simple-field .label{font-size:11.5px;color:var(--jp-muted)}
.simple-field input.field{width:100%;font-family:var(--jp-mono);font-size:12px}
.simple-field-label{display:flex;align-items:baseline;gap:8px}
.simple-code-error{color:var(--jp-danger);font-size:11px}
.simple-code{position:relative;height:104px;border:1px solid var(--jp-border);border-radius:7px;background:var(--jp-editor-bg);overflow:hidden;font:12px/20px var(--jp-mono)}
.simple-code.body{height:180px}
.simple-code-hl,.simple-code-input{position:absolute;inset:0;margin:0;padding:8px 10px;font:inherit;line-height:20px;white-space:pre;tab-size:2;border:0;box-sizing:border-box}
.simple-code-hl{color:var(--jp-fg);pointer-events:none;z-index:1;overflow:visible;min-width:100%;min-height:100%;will-change:transform}
.simple-code-input{color:transparent;caret-color:var(--jp-caret);background:transparent;resize:none;outline:none;z-index:2;overflow:auto;-webkit-text-fill-color:transparent}
.simple-code-input::selection{background:var(--jp-selection);color:transparent}
.simple-code-input::placeholder{color:var(--jp-muted);-webkit-text-fill-color:var(--jp-muted);opacity:1}
.simple-json-key{color:var(--jp-operator)}
.simple-json-string{color:var(--jp-value)}
.simple-json-number,.simple-json-literal{color:var(--jp-value-block)}
.simple-json-punct{color:var(--jp-muted)}
.simple-values{margin-top:18px;border-top:1px solid var(--jp-border);padding-top:12px}
.simple-values h3{margin:0 0 4px;font-size:12px;color:var(--jp-fg)}
.simple-values p{margin:0 0 8px}
.simple-values textarea{width:100%;min-height:120px;padding:10px;border-radius:7px;border:1px solid var(--jp-border);background:var(--jp-editor-bg);color:var(--jp-fg);font:12.5px/20px var(--jp-mono);resize:vertical;outline:none}
/* 抓包页 */
.capture-tab-bar{display:flex;align-items:center;gap:8px;padding:6px 14px 0;border-bottom:1px solid var(--jp-border);background:var(--jp-panel);flex:none}
.capture-tabs{display:flex;align-items:center;gap:4px;flex:1;min-width:0;overflow-x:auto;overflow-y:hidden;scrollbar-width:thin;padding-bottom:0}
.tab-group-toggle{flex:none;margin-bottom:4px;font-size:11.5px}
.tab-group-toggle.active{border-color:var(--jp-accent);background:var(--jp-accent-soft);color:var(--jp-accent)}
.capture-tabs button{display:inline-flex;align-items:center;gap:6px;max-width:260px;padding:6px 12px 7px;background:none;border:1px solid transparent;border-bottom:2px solid transparent;border-radius:6px 6px 0 0;color:var(--jp-muted);cursor:pointer;font-size:12.5px;font-weight:500;white-space:nowrap;flex:0 0 auto}
.capture-tabs button:hover{color:var(--jp-fg);background:var(--jp-panel-2)}
.capture-tabs button.active{color:var(--jp-fg);border-bottom-color:var(--jp-accent);background:var(--jp-panel-2)}
.capture-tabs button.imported .capture-tab-label{color:var(--jp-info)}
.capture-tab-label{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:210px;font-family:var(--jp-mono);font-size:11.5px}
.capture-tab-count{flex:none;min-width:18px;padding:0 5px;border-radius:999px;background:var(--jp-panel-2);border:1px solid var(--jp-border);color:var(--jp-muted);font-size:10.5px;line-height:16px;text-align:center;font-family:var(--jp-mono)}
.capture-tabs button.active .capture-tab-count{border-color:var(--jp-accent);color:var(--jp-accent)}
.captures-layout{flex:1;min-height:0;display:grid;grid-template-columns:minmax(420px,1fr) minmax(380px,46%)}
.captures-layout.no-detail{grid-template-columns:1fr!important}
.captures-layout.no-detail .splitter,.captures-layout.no-detail .capture-detail{display:none}
.capture-list{display:flex;flex-direction:column;min-width:0;min-height:0}
.selection-bar{display:flex;align-items:center;gap:10px;padding:6px 20px;border-bottom:1px solid var(--jp-border);background:var(--jp-panel-2);font-size:12.5px;color:var(--jp-fg)}
.selection-bar .spacer{flex:1}
.capture-table{position:relative;flex:1;overflow:auto;font-size:12.5px;user-select:none;-webkit-user-select:none}
.capture-table table{table-layout:fixed;border-collapse:collapse}
.capture-table th{position:sticky;top:0;background:var(--jp-panel);text-align:left;padding:8px 12px 8px 10px;font-weight:600;font-size:11.5px;color:var(--jp-muted);border-bottom:1px solid var(--jp-border);text-transform:uppercase;letter-spacing:.04em;overflow:visible}
/* 常驻列边界线 + 抓手，命中区跨在列边界两侧 */
.col-resizer{position:absolute;right:-5px;top:0;bottom:0;width:10px;cursor:col-resize;touch-action:none;z-index:3;display:flex;align-items:center;justify-content:center;transition:background .12s}
.col-resizer::before{content:'';position:absolute;top:0;bottom:0;left:50%;width:1px;transform:translateX(-50%);background:var(--jp-border);transition:background .12s,width .12s,box-shadow .12s}
.col-resizer::after{content:'';width:3px;height:15px;background-image:radial-gradient(circle,var(--jp-muted) 1px,transparent 1.2px);background-size:3px 5px;opacity:.7;transition:opacity .12s,height .12s}
.col-resizer:hover,.col-resizer.dragging{background:var(--jp-accent-soft)}
.col-resizer:hover::before,.col-resizer.dragging::before{width:2px;background:var(--jp-accent);box-shadow:0 0 0 2px var(--jp-accent-soft)}
.col-resizer:hover::after,.col-resizer.dragging::after{opacity:1;height:20px;background-image:radial-gradient(circle,var(--jp-accent) 1px,transparent 1.2px)}
.capture-table th:last-child .col-resizer{right:0;width:6px}
.capture-table th:last-child .col-resizer::before{left:auto;right:0;transform:none}
.col-resize-guide{position:absolute;width:2px;z-index:2;pointer-events:none;background:var(--jp-accent);box-shadow:0 0 0 1px var(--jp-accent-soft);opacity:.85}
body.jp-col-resizing,body.jp-col-resizing *{cursor:col-resize!important;user-select:none!important}
.capture-table td{padding:7px 10px;border-bottom:1px solid var(--jp-border);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:0}
.capture-table tr{cursor:pointer}
.capture-table tr:hover td{background:var(--jp-panel-2)}
.capture-table tr.selected td{background:var(--jp-accent-soft)}
.capture-table tr.row-selected{background:var(--jp-accent-soft)}
.capture-table tr.row-selected td{background:transparent}
.capture-table tr.row-selected td:first-child{box-shadow:inset 3px 0 0 var(--jp-accent)}
.context-menu{position:fixed;z-index:1000;min-width:180px;padding:4px;border-radius:8px;border:1px solid var(--jp-border);background:var(--jp-panel-2);box-shadow:0 10px 30px rgba(0,0,0,.35)}
.context-menu .menu-title{padding:6px 10px;margin-bottom:4px;border-bottom:1px solid var(--jp-border);color:var(--jp-muted);font-size:11.5px}
.context-menu button{display:block;width:100%;padding:7px 10px;border:0;border-radius:5px;background:transparent;color:var(--jp-fg);font-size:12.5px;text-align:left;cursor:pointer;white-space:nowrap}
.context-menu button:hover{background:var(--jp-accent-soft)}
.column-menu{position:fixed;z-index:1001;min-width:195px;max-height:70vh;overflow:auto;padding:6px;border-radius:8px;border:1px solid var(--jp-border);background:var(--jp-panel-2);box-shadow:0 10px 30px rgba(0,0,0,.35)}
.column-menu .column-option{display:flex;align-items:center;gap:8px;padding:5px 8px;border-radius:5px;font-size:12.5px;cursor:pointer;white-space:nowrap}
.column-menu .column-option:hover{background:var(--jp-accent-soft)}
.column-menu .btn{margin-top:6px;width:100%;justify-content:center}
.method{font-family:var(--jp-mono);font-weight:600;font-size:11.5px;padding:1px 6px;border-radius:4px;background:var(--jp-panel-2)}
.method.get{color:var(--jp-method-get)}.method.post{color:var(--jp-method-post)}.method.put{color:var(--jp-method-put)}.method.delete{color:var(--jp-method-delete)}.method.connect{color:var(--jp-method-connect)}
.status{font-family:var(--jp-mono);font-weight:600}
.status.s2{color:var(--jp-success)}.status.s3{color:var(--jp-info)}.status.s4{color:var(--jp-warning)}.status.s5{color:var(--jp-danger)}
.url-cell{font-family:var(--jp-mono);font-size:12px}
.url-cell .host{color:var(--jp-muted)}
.size-cell,.time-cell{color:var(--jp-muted);font-family:var(--jp-mono);font-size:11.5px}
.capture-detail{display:flex;flex-direction:column;min-width:0;min-height:0;background:var(--jp-panel)}
.detail-head{padding:12px 16px;border-bottom:1px solid var(--jp-border)}
.detail-head .line{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.detail-head .url{font-family:var(--jp-mono);font-size:12.5px;word-break:break-all;margin-top:6px}
.detail-tabs{display:flex;border-bottom:1px solid var(--jp-border)}
.detail-tabs button{padding:8px 14px;background:none;border:0;border-bottom:2px solid transparent;color:var(--jp-muted);cursor:pointer;font-size:12.5px}
.detail-tabs button.active{color:var(--jp-fg);border-bottom-color:var(--jp-accent)}
.detail-body{flex:1;overflow:auto;padding:12px 16px;font-size:12.5px}
.connect-guide{border:1px solid var(--jp-border);border-radius:8px;background:var(--jp-panel-2);padding:12px 14px;margin-bottom:12px}
.connect-guide-title{font-weight:600;font-size:13px;margin-bottom:6px}
.connect-guide-desc{color:var(--jp-muted);line-height:1.6;margin:0 0 10px}
.connect-ready{padding:6px 10px;border-radius:6px;font-size:12px;margin-bottom:8px}
.connect-ready.ok{color:var(--jp-success);background:rgba(45,197,126,.12)}
.connect-ready.warn{color:var(--jp-warning);background:rgba(240,170,40,.12)}
.connect-settings{font-size:12px}
.connect-settings summary{cursor:pointer;color:var(--jp-muted)}
.connect-steps{display:flex;flex-direction:column;gap:8px;margin-top:8px}
.connect-step{border-top:1px solid var(--jp-border);padding-top:8px}
.connect-settings .connect-step:first-child{border-top:0;padding-top:0}
.connect-step-head{display:flex;align-items:center;gap:8px;font-size:12.5px}
.step-num{display:inline-flex;align-items:center;justify-content:center;width:18px;height:18px;border-radius:50%;background:var(--jp-accent-soft);color:var(--jp-accent);font-size:11px;font-weight:600;flex:none}
.step-label{font-weight:600}
.step-badge{margin-left:auto;font-size:11px;padding:2px 8px;border-radius:999px}
.step-badge.ok{background:rgba(45,197,126,.14);color:var(--jp-success)}
.step-badge.warn{background:rgba(240,170,40,.14);color:var(--jp-warning)}
.connect-actions{display:flex;flex-wrap:wrap;gap:6px;margin-top:8px}
.connect-feedback{margin-top:8px;padding:6px 10px;border-radius:6px;font-size:12px}
.connect-feedback.ok{color:var(--jp-success);background:rgba(45,197,126,.12)}
.connect-feedback.warn{color:var(--jp-warning);background:rgba(240,170,40,.12)}
.connect-command{margin-top:8px;padding:8px 10px;border-radius:6px;background:var(--jp-editor-bg);border:1px solid var(--jp-border);white-space:pre-wrap;word-break:break-all}
.connect-step .sub{margin:6px 0 8px;line-height:1.6}
.connect-guide > .sub{margin:8px 0;line-height:1.6}
.connect-guide > .btn.sm{margin-top:4px}
.detail-section{border-top:1px solid var(--jp-border);padding:10px 0}
.detail-section:first-child{border-top:0;padding-top:0}
.detail-section summary{cursor:pointer;font-weight:600;color:var(--jp-fg);margin-bottom:8px;font-size:12px}
.body-expand{padding:10px 0}
.preview-image-wrap{display:flex;justify-content:center;align-items:flex-start;padding:12px;background:var(--jp-editor-bg);border:1px solid var(--jp-border);border-radius:8px;overflow:auto}
.preview-image{max-width:100%;max-height:calc(100vh - 280px);object-fit:contain}
.hl-key{color:var(--jp-pattern)}
.hl-string{color:var(--jp-value)}
.hl-number{color:var(--jp-wildcard)}
.hl-bool{color:var(--jp-operator)}
.hl-comment{color:var(--jp-comment);font-style:italic}
.hl-tag{color:var(--jp-method-delete)}
.hl-attr{color:var(--jp-group)}
.hl-prop{color:var(--jp-info)}
.hl-keyword{color:var(--jp-regex)}
a.btn.sm{text-decoration:none;display:inline-flex;align-items:center}
.kv{display:grid;grid-template-columns:minmax(140px,32%) 1fr;gap:4px 12px}
.kv .k{color:var(--jp-muted);font-family:var(--jp-mono);font-size:12px}
.kv .v{font-family:var(--jp-mono);font-size:12px;word-break:break-all}
.mono{font-family:var(--jp-mono);white-space:pre-wrap;word-break:break-word;font-size:12px;line-height:1.6}
.code-view{display:flex;align-items:stretch;max-height:calc(100vh - 300px);border:1px solid var(--jp-border);border-radius:7px;background:var(--jp-editor-bg);overflow:hidden;font:12px/1.6 var(--jp-mono)}
.code-gutter{flex:0 0 auto;min-width:44px;margin:0;padding:10px 10px 10px 12px;border-right:1px solid var(--jp-border);background:var(--jp-gutter-bg);color:var(--jp-muted);text-align:right;white-space:pre;user-select:none;overflow:hidden}
.code-content{flex:1;min-width:0;margin:0;padding:10px 12px;overflow:auto;white-space:pre;word-break:normal;tab-size:2}
.body-toolbar + .code-view{border-radius:0 0 7px 7px;border-top:0}
.body-toolbar{display:flex;align-items:center;gap:6px;padding:8px 12px;border-bottom:1px solid var(--jp-border);background:var(--jp-panel-2)}
.body-toolbar .hint{color:var(--jp-muted);font-size:11.5px;margin-left:0}
.body-toolbar .hint.warn{color:var(--jp-warning)}
.body-toolbar .spacer{flex:1}
.rule-chip{display:inline-block;font-family:var(--jp-mono);font-size:11.5px;padding:2px 8px;border-radius:999px;background:var(--jp-accent-soft);color:var(--jp-fg);margin:2px 4px 2px 0;cursor:pointer}
.rule-filter-row{display:flex;align-items:center;gap:8px;margin:2px 0}
.rule-filter-row .rule-chip{margin:0;max-width:70%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
select.field.rule-filter{min-width:150px;font-size:12.5px}
.empty{display:grid;place-items:center;height:100%;color:var(--jp-muted);text-align:center;font-size:13px;padding:30px}
.empty .big{font-size:34px;opacity:.4;margin-bottom:8px}
/* 插件页 */
.cards{display:grid;grid-template-columns:repeat(auto-fill,minmax(300px,1fr));gap:14px;padding:20px}
.card{padding:16px;border-radius:10px;background:var(--jp-panel);border:1px solid var(--jp-border)}
.card h3{margin:0 0 4px;font-size:14px}
.card .ver{color:var(--jp-muted);font-size:11.5px;font-family:var(--jp-mono)}
.card p{color:var(--jp-muted);font-size:12.5px;margin:6px 0 10px}
.card .tags{display:flex;flex-wrap:wrap;gap:6px}
.tag{font-family:var(--jp-mono);font-size:11px;padding:2px 8px;border-radius:999px;background:var(--jp-panel-2);border:1px solid var(--jp-border);color:var(--jp-fg)}
/* 概览 */
.overview{padding:20px;display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:14px;align-content:start}
.stat{padding:16px;border-radius:10px;background:var(--jp-panel);border:1px solid var(--jp-border)}
.stat .label{color:var(--jp-muted);font-size:12px}
.stat .value{font-size:26px;font-weight:700;margin-top:4px;font-family:var(--jp-mono)}
.stat .value.ok{color:var(--jp-success)}
.howto{padding:0 20px 20px;max-width:820px}
.howto h2{font-size:14px;margin:18px 0 8px}
.howto pre{padding:12px 14px;border-radius:8px;background:var(--jp-editor-bg);border:1px solid var(--jp-border);font:12px/20px var(--jp-mono);overflow:auto}
.howto code{padding:1px 4px;border:1px solid var(--jp-code-border);border-radius:4px;background:var(--jp-code-bg);color:var(--jp-code-fg);font-family:var(--jp-mono)}
/* 文档页 */
.docs-body{display:block;overflow:auto;padding:20px}
.docs-content{max-width:980px}
.docs-section{margin-bottom:24px}
.docs-section h2{font-size:14px;margin:0 0 4px;color:var(--jp-fg)}
.docs-section h3{font-size:12px;margin:14px 0 6px;color:var(--jp-muted);text-transform:uppercase;letter-spacing:.05em}
.docs-section .sub{display:block;margin:0 0 10px}
.docs-section pre.mono{padding:10px 12px;border-radius:7px;background:var(--jp-editor-bg);border:1px solid var(--jp-border)}
.docs-table{border:1px solid var(--jp-border);border-radius:8px;overflow:hidden}
.docs-row{display:grid;grid-template-columns:minmax(160px,28%) 1fr;gap:4px 14px;padding:7px 12px;border-bottom:1px solid var(--jp-border);font-size:12.5px}
.docs-row:last-child{border-bottom:0}
.docs-row:nth-child(odd){background:var(--jp-panel-2)}
.docs-row code{padding:1px 5px;border:1px solid var(--jp-code-border);border-radius:4px;background:var(--jp-code-bg);color:var(--jp-code-fg);font-family:var(--jp-mono);word-break:break-all}
.docs-row .docs-kind{font:11px var(--jp-mono);color:var(--jp-muted);align-self:center}
.docs-row .docs-desc{color:var(--jp-muted)}
.docs-row .docs-syntax{grid-column:1/-1;font:11.5px var(--jp-mono);color:var(--jp-muted)}
.docs-row .docs-example{grid-column:1/-1;padding:2px 6px;border:1px solid var(--jp-code-border);border-radius:4px;background:var(--jp-code-bg);color:var(--jp-code-fg);font-family:var(--jp-mono);cursor:copy}
.docs-row .docs-example:hover{background:var(--jp-accent-soft)}
.docs-shortcut{margin-bottom:10px;width:100%;justify-content:center}
.toast{position:fixed;right:20px;bottom:20px;padding:10px 14px;border-radius:8px;background:var(--jp-panel);border:1px solid var(--jp-border);box-shadow:0 10px 30px rgba(0,0,0,.45);font-size:12.5px;z-index:50;opacity:0;transform:translateY(8px);transition:all .2s}
.toast.show{opacity:1;transform:none}
.toast.error{border-color:var(--jp-danger)}
.toast.ok{border-color:var(--jp-success)}
@media (max-width:1100px){.app{grid-template-columns:64px 1fr}.sidebar a span.label,.sidebar .section,.sidebar .foot{display:none}.sidebar a{justify-content:center}.rules-layout{grid-template-columns:1fr!important}.rules-side{display:none}.captures-layout{grid-template-columns:1fr!important}.splitter{display:none}}
.app.compact{grid-template-columns:1fr;grid-template-rows:52px 1fr}
.app.compact .topbar{grid-column:1;grid-row:1;gap:8px;padding:0 10px}
.app.compact .brand small{display:none}
.app.compact .pill{display:none}
.app.compact .sidebar{display:none}
.app.compact .main{grid-column:1;grid-row:2}
/* 系统代理与抓包过滤条 */
.system-proxy-bar{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:10px 12px;margin:0 0 12px;border:1px solid var(--jp-border);border-radius:8px;background:var(--jp-panel)}
.system-proxy-bar .field{max-width:240px}
.system-proxy-bar .sub{font-size:11.5px;color:var(--jp-muted)}
.capture-filters{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:8px 20px;border-bottom:1px solid var(--jp-border);background:var(--jp-panel)}
.filter-field{display:inline-flex;align-items:center;gap:4px;font-size:11.5px;color:var(--jp-muted)}
.filter-field .field{width:110px;padding:4px 7px;font-size:12px}
.filter-field .negate{padding:2px 7px;min-width:26px;justify-content:center;font-size:14px;color:var(--jp-muted)}
.filter-field .negate.active{background:var(--jp-danger);border-color:var(--jp-danger);color:#fff}
.capture-filters>.sub{font-size:11px;color:var(--jp-muted)}
.plugin-panel{flex:1;min-width:280px;padding:10px 12px;border:1px solid var(--jp-border);border-radius:8px;background:var(--jp-panel-2)}
.plugin-panel h3{margin:0 0 4px;font-size:13px}
.plugin-panel .card{margin-bottom:8px}
`;
