/**
 * 深浅色主题（框架无关，console 与 VSCode webview 共用）。
 * 参考 template/web 的主题 store：localStorage 持久化 + HTML 属性 + 系统/跨标签同步。
 * 三态模式：auto（默认，跟随系统 prefers-color-scheme）/ light / dark。
 * @module ui/theme
 */

export const THEME_STORAGE_KEY = 'jproxy-theme';
export const COLOR_MODES = ['auto', 'light', 'dark'] as const;
export type ColorMode = (typeof COLOR_MODES)[number];
export type ResolvedMode = 'light' | 'dark';
export const DEFAULT_MODE: ColorMode = 'auto';

const listeners = new Set<() => void>();

function readStoredMode(): ColorMode {
  try {
    if (typeof localStorage === 'undefined') return DEFAULT_MODE;
    const saved = localStorage.getItem(THEME_STORAGE_KEY);
    if ((COLOR_MODES as readonly string[]).includes(saved || '')) return saved as ColorMode;
  } catch {
    /* storage may be disabled */
  }
  return DEFAULT_MODE;
}

let currentMode: ColorMode = readStoredMode();
/** 宿主（VS Code 及派生编码工具）提供的明暗偏好；auto 模式下优先于系统偏好 */
let hostResolved: ResolvedMode | undefined;

/** 读取系统深浅色偏好 */
export function systemPrefersDark(): boolean {
  try {
    if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
      return window.matchMedia('(prefers-color-scheme: dark)').matches;
    }
  } catch {
    /* ignore */
  }
  return false;
}

/** 实际生效的模式：auto 时优先用宿主主题，其次解析系统偏好 */
export function getResolvedMode(): ResolvedMode {
  if (currentMode !== 'auto') return currentMode;
  return hostResolved ?? (systemPrefersDark() ? 'dark' : 'light');
}

/**
 * 由宿主（编码工具）注入明暗偏好，使 auto 模式跟随编辑器主题。
 * 传 undefined 表示宿主未提供，回退到系统偏好；手动 light/dark 不受影响。
 */
export function setHostTheme(mode: ResolvedMode | undefined): void {
  if (hostResolved === mode) return;
  hostResolved = mode;
  if (currentMode === 'auto') {
    applyTheme();
    for (const listener of listeners) listener();
  }
}

/** 把解析后的主题写到 documentElement：CSS 用 data-theme 覆盖令牌、data-theme-mode 区分跟随来源 */
export function applyTheme(): void {
  try {
    if (typeof document === 'undefined') return;
    const root = document.documentElement;
    const resolved = getResolvedMode();
    root.setAttribute('data-theme', resolved);
    root.setAttribute('data-theme-mode', currentMode);
    root.style.colorScheme = resolved;
  } catch {
    /* ignore */
  }
}
applyTheme();

export function getMode(): ColorMode {
  return currentMode;
}

export function setMode(next: ColorMode): void {
  if (!(COLOR_MODES as readonly string[]).includes(next) || next === currentMode) return;
  currentMode = next;
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(THEME_STORAGE_KEY, next);
  } catch {
    /* ignore */
  }
  applyTheme();
  for (const listener of listeners) listener();
}

/** 顶栏按钮循环：auto → light → dark → auto */
export function toggleMode(): ColorMode {
  const next: ColorMode = currentMode === 'auto' ? 'light' : currentMode === 'light' ? 'dark' : 'auto';
  setMode(next);
  return currentMode;
}

export function subscribeTheme(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** 首屏防闪烁脚本：在 bundle 执行前写属性，auto 时优先用宿主主题、否则 matchMedia */
export function themeBootstrapScript(hostMode?: ResolvedMode): string {
  const host = hostMode ? `var h='${hostMode}';` : 'var h=null;';
  return `(function(){try{var r=document.documentElement;${host}var m=localStorage.getItem('${THEME_STORAGE_KEY}');if(m!=='light'&&m!=='dark'&&m!=='auto')m='${DEFAULT_MODE}';var dark=m==='dark'||(m==='auto'&&(h?h==='dark':(window.matchMedia&&window.matchMedia('(prefers-color-scheme: dark)').matches)));r.setAttribute('data-theme',dark?'dark':'light');r.setAttribute('data-theme-mode',m);r.style.colorScheme=dark?'dark':'light';}catch(e){var r=document.documentElement;r.setAttribute('data-theme','light');r.setAttribute('data-theme-mode','auto');}})();`;
}

/** 跨标签页同步：storage 事件 */
export function watchThemeChanges(): () => void {
  if (typeof window === 'undefined') return () => undefined;
  const handler = (event: StorageEvent) => {
    if (event.key !== THEME_STORAGE_KEY) return;
    const value = event.newValue;
    const next: ColorMode = value === 'light' || value === 'dark' || value === 'auto' ? value : DEFAULT_MODE;
    if (next !== currentMode) setMode(next);
  };
  window.addEventListener('storage', handler);
  return () => window.removeEventListener('storage', handler);
}

/** 系统深浅色变化时：仅 auto 模式重新解析（返回清理函数） */
export function watchSystemTheme(): () => void {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return () => undefined;
  try {
    const query = window.matchMedia('(prefers-color-scheme: dark)');
    const handler = () => {
      if (currentMode === 'auto') {
        applyTheme();
        for (const listener of listeners) listener();
      }
    };
    if (typeof query.addEventListener === 'function') query.addEventListener('change', handler);
    else query.addListener(handler);
    return () => {
      if (typeof query.removeEventListener === 'function') query.removeEventListener('change', handler);
      else query.removeListener(handler);
    };
  } catch {
    return () => undefined;
  }
}

/** 供测试使用：仅重置内存状态，不写 localStorage */
export function resetThemeForTest(mode: ColorMode = DEFAULT_MODE): void {
  currentMode = mode;
  hostResolved = undefined;
  applyTheme();
}
