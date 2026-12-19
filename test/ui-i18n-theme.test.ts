import { afterEach, beforeAll, describe, expect, it } from 'vitest';

/**
 * UI 的 i18n / theme 模块需要 document / localStorage / window / navigator。
 * 测试环境是 node，这里用最小可控 stub（不引入 jsdom 依赖），在 stub 就绪后动态 import。
 */
const storage = new Map<string, string>();
let prefersDark = false;
let systemLanguage = 'zh-CN';
const mediaListeners = new Set<() => void>();
const windowListeners = new Map<string, Set<() => void>>();

const documentElement = {
  lang: '',
  style: { colorScheme: '' } as { colorScheme: string },
  attributes: {} as Record<string, string>,
  setAttribute(name: string, value: string) {
    this.attributes[name] = value;
  },
  getAttribute(name: string) {
    return this.attributes[name] ?? null;
  }
};

const mediaQuery = {
  get matches() {
    return prefersDark;
  },
  addEventListener(_name: string, fn: () => void) {
    mediaListeners.add(fn);
  },
  removeEventListener(_name: string, fn: () => void) {
    mediaListeners.delete(fn);
  },
  addListener(fn: () => void) {
    mediaListeners.add(fn);
  },
  removeListener(fn: () => void) {
    mediaListeners.delete(fn);
  }
};

function fireMediaChange(): void {
  for (const listener of mediaListeners) listener();
}
function fireWindowEvent(type: string): void {
  for (const listener of windowListeners.get(type) || []) listener();
}

interface RendererGlobal {
  localStorage: Storage;
  document: Document;
  window: Window & typeof globalThis;
}

beforeAll(() => {
  const g = globalThis as RendererGlobal;
  g.localStorage = {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => void storage.set(key, String(value)),
    removeItem: (key: string) => void storage.delete(key),
    clear: () => storage.clear(),
    key: (index: number) => Array.from(storage.keys())[index] ?? null,
    get length() {
      return storage.size;
    }
  };
  g.document = { documentElement } as unknown as Document;
  g.window = {
    matchMedia: () => mediaQuery,
    addEventListener: (type: string, fn: () => void) => {
      if (!windowListeners.has(type)) windowListeners.set(type, new Set());
      windowListeners.get(type)!.add(fn);
    },
    removeEventListener: (type: string, fn: () => void) => {
      windowListeners.get(type)?.delete(fn);
    }
  } as unknown as Window & typeof globalThis;
  Object.defineProperty(globalThis, 'navigator', {
    value: {
      get language() {
        return systemLanguage;
      }
    },
    configurable: true
  });
});

type I18n = typeof import('../src/ui/i18n');
type Theme = typeof import('../src/ui/theme');
let i18n: I18n;
let theme: Theme;

beforeAll(async () => {
  i18n = await import('../src/ui/i18n');
  theme = await import('../src/ui/theme');
});

function leafKeys(value: unknown, prefix = ''): string[] {
  if (value === null || typeof value !== 'object') return [prefix];
  return Object.entries(value as Record<string, unknown>).flatMap(([key, child]) =>
    leafKeys(child, prefix ? `${prefix}.${key}` : key)
  );
}

afterEach(() => {
  storage.clear();
  prefersDark = false;
  systemLanguage = 'zh-CN';
  mediaListeners.clear();
  windowListeners.clear();
  i18n?.resetLocaleForTest('zh-CN');
  theme?.resetThemeForTest(theme.DEFAULT_MODE);
});

describe('i18n 默认跟随系统语言', () => {
  it('中英文 key 集合完全一致（防止漏翻译）', () => {
    const zh = leafKeys(i18n.messages['zh-CN']).sort();
    const en = leafKeys(i18n.messages['en-US']).sort();
    expect(en.filter((key) => !zh.includes(key))).toEqual([]);
    expect(zh.filter((key) => !en.includes(key))).toEqual([]);
    expect(zh.length).toBeGreaterThan(60);
  });

  it('detectLocaleFromSystem 按 navigator.language 推断', () => {
    systemLanguage = 'zh-TW';
    expect(i18n.detectLocaleFromSystem()).toBe('zh-CN');
    systemLanguage = 'en-GB';
    expect(i18n.detectLocaleFromSystem()).toBe('en-US');
    systemLanguage = 'fr-FR';
    expect(i18n.detectLocaleFromSystem()).toBe('zh-CN');
  });

  it('t() 按当前语言翻译并插值 {{param}}', () => {
    expect(i18n.t('nav.rules')).toBe('规则');
    expect(i18n.t('topbar.captures', { n: 7 })).toBe('抓包 7');
    i18n.setLocale('en-US');
    expect(i18n.t('nav.rules')).toBe('Rules');
    expect(i18n.t('topbar.captures', { n: 7 })).toBe('Captures 7');
    expect(i18n.t('rules.errorsUnsaved', { n: 2 })).toBe('2 errors, not saved');
  });

  it('缺失 key 回退 key 本身', () => {
    i18n.setLocale('en-US');
    expect(i18n.t('nav.notExist')).toBe('nav.notExist');
  });

  it('setLocale 持久化并同步 <html lang>；跟随系统时不写 localStorage', () => {
    i18n.setLocale('en-US');
    expect(storage.get(i18n.LOCALE_STORAGE_KEY)).toBe('en-US');
    expect(documentElement.lang).toBe('en-US');
    expect(i18n.toggleLocale()).toBe('zh-CN');
    expect(i18n.getLocale()).toBe('zh-CN');
    expect(documentElement.lang).toBe('zh-CN');
  });

  it('系统语言变化时跟随，但用户手动选择后不再跟随', () => {
    const unwatch = i18n.watchSystemLocale();
    expect(i18n.hasExplicitLocale()).toBe(false);

    systemLanguage = 'en-US';
    fireWindowEvent('languagechange');
    expect(i18n.getLocale()).toBe('en-US');
    expect(documentElement.lang).toBe('en-US');
    expect(storage.has(i18n.LOCALE_STORAGE_KEY)).toBe(false); // 跟随时不持久化

    i18n.setLocale('zh-CN'); // 用户显式选择
    expect(i18n.hasExplicitLocale()).toBe(true);
    systemLanguage = 'en-US';
    fireWindowEvent('languagechange');
    expect(i18n.getLocale()).toBe('zh-CN'); // 不再跟随

    unwatch();
  });

  it('localeBootstrapScript 在无保存值时按系统语言写 lang', () => {
    const script = i18n.localeBootstrapScript();
    expect(script).toContain(i18n.LOCALE_STORAGE_KEY);
    expect(script).toContain('navigator.language');
    expect(script).toContain('zh-CN');
  });
});

describe('theme 默认跟随系统深浅色', () => {
  it('默认 auto，解析结果跟随系统偏好', () => {
    expect(theme.COLOR_MODES).toEqual(['auto', 'light', 'dark']);
    expect(theme.DEFAULT_MODE).toBe('auto');
    expect(theme.getMode()).toBe('auto');
    expect(theme.getResolvedMode()).toBe('light'); // 当前 prefersDark=false
    expect(documentElement.getAttribute('data-theme')).toBe('light');

    prefersDark = true;
    theme.applyTheme();
    expect(theme.getResolvedMode()).toBe('dark');
    expect(documentElement.getAttribute('data-theme')).toBe('dark');
  });

  it('系统偏好变化时 auto 模式重新解析，手动模式不受影响', () => {
    const unwatch = theme.watchSystemTheme();
    expect(theme.getMode()).toBe('auto');

    prefersDark = true;
    fireMediaChange();
    expect(documentElement.getAttribute('data-theme')).toBe('dark');

    theme.setMode('light'); // 用户固定为浅色
    prefersDark = false;
    fireMediaChange();
    expect(documentElement.getAttribute('data-theme')).toBe('light');

    unwatch();
  });

  it('toggleMode 三态循环 auto → light → dark → auto', () => {
    expect(theme.getMode()).toBe('auto');
    expect(theme.toggleMode()).toBe('light');
    expect(theme.toggleMode()).toBe('dark');
    expect(theme.toggleMode()).toBe('auto');
  });

  it('setMode 持久化并写 data-theme / color-scheme', () => {
    theme.setMode('dark');
    expect(storage.get(theme.THEME_STORAGE_KEY)).toBe('dark');
    expect(documentElement.getAttribute('data-theme')).toBe('dark');
    expect(documentElement.style.colorScheme).toBe('dark');
  });

  it('首屏脚本包含 auto 与 matchMedia', () => {
    const script = theme.themeBootstrapScript();
    expect(script).toContain(theme.THEME_STORAGE_KEY);
    expect(script).toContain('auto');
    expect(script).toContain('matchMedia');
    expect(script).toContain("setAttribute('data-theme'");
  });
});

describe('theme 跟随编码工具主题', () => {
  it('auto 模式优先采用宿主主题，而非系统偏好', () => {
    prefersDark = false;
    theme.setHostTheme('dark');
    expect(theme.getResolvedMode()).toBe('dark');
    expect(documentElement.getAttribute('data-theme')).toBe('dark');

    theme.setHostTheme('light');
    expect(theme.getResolvedMode()).toBe('light');
    expect(documentElement.getAttribute('data-theme')).toBe('light');

    theme.setHostTheme(undefined);
    expect(theme.getResolvedMode()).toBe('light'); // 回退系统偏好
    prefersDark = true;
    expect(theme.getResolvedMode()).toBe('dark');
  });

  it('手动 light/dark 不受宿主主题影响', () => {
    theme.setHostTheme('dark');
    theme.setMode('light');
    expect(theme.getResolvedMode()).toBe('light');
    expect(documentElement.getAttribute('data-theme-mode')).toBe('light');

    theme.setHostTheme('light');
    expect(theme.getResolvedMode()).toBe('light');
    expect(documentElement.getAttribute('data-theme-mode')).toBe('light');
  });

  it('宿主主题变化时通知订阅者，且 data-theme-mode 标记跟随来源', () => {
    let notified = 0;
    const off = theme.subscribeTheme(() => notified++);
    expect(documentElement.getAttribute('data-theme-mode')).toBe('auto');
    theme.setHostTheme('dark');
    expect(notified).toBe(1);
    theme.setHostTheme('dark'); // 相同值不重复通知
    expect(notified).toBe(1);
    off();
  });

  it('bootstrap 脚本支持宿主主题入参并写入 data-theme-mode', () => {
    const script = theme.themeBootstrapScript('dark');
    expect(script).toContain("var h='dark'");
    expect(script).toContain("setAttribute('data-theme-mode'");
    expect(script).toContain("h==='dark'");
  });
});
