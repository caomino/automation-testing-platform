import js from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    // autohub/ 为已从 git 树移除的休眠源码（见 commit 2924f22），无生产代码引用，
    // 且 dist/autohub 必须保持缺失以防 exploreViaAutoHub 走假模板。
    // 故不纳入 lint 门禁 —— 避免反向逼迫维护一个刻意保持隔离的废弃模块。
    ignores: ['**/dist/**', '**/node_modules/**', '**/coverage/**', '**/autohub/**'],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    rules: {
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
      '@typescript-eslint/consistent-type-imports': 'error',
      '@typescript-eslint/no-unused-expressions': 'off',
    },
  },
  {
    // playwright-engine.ts 内含大量 `page.evaluate(fn)` 的浏览器内序列化代码
    // （会被 toString 后送进浏览器执行）。ESLint 对这类上下文里正则转义的判定不可靠：
    // 实测同一文件第 85 行的 `\s+`（合法且必要的空白类）被误报为「不必要的转义」，
    // 而第 1053 行完全相同的 `/\s+/g` 却正常 —— 同文件同规则表现不一致。
    // 若按提示去掉反斜杠，正则会退化为只匹配字面字母 s，空白归一化失效（已实测）。
    // 故对该文件关闭此规则，其余文件仍受门禁约束。
    files: ['packages/engine-mcp/src/playwright-engine.ts'],
    rules: {
      'no-useless-escape': 'off',
    },
  },
);
