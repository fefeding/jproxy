import { defineConfig, configDefaults } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    exclude: [...configDefaults.exclude, 'vscode/**'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json', 'html'],
      include: ['src/**/*.ts'],
      exclude: ['**/*.test.ts', '**/*.spec.ts', '**/*.config.*'],
      thresholds: {
        statements: 64,
        lines: 64,
        branches: 75,
        functions: 80,
        // CLI 混有文件/进程副作用，按当前稳定可覆盖的水平单独兜底，
        // 避免全局阈值掩盖它的覆盖率；提升后可同步上调此处的数值。
        'src/cli.ts': { statements: 54, lines: 54, branches: 72, functions: 60 }
      }
    }
  }
});
