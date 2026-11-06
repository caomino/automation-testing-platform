// 根 node_modules 未安装 vitest（它装在 workspace 子包里），从根 import 'vitest/config'
// 会导致配置加载失败 ⇒ 整个 scripts 测试跑不起来（2026-11-05 实测）。
// 纯对象配置不依赖包解析；执行方式：
//   ./packages/app/node_modules/.bin/vitest run --config vitest.scripts.config.ts
export default {
  test: {
    include: ['scripts/**/*.test.mjs'],
    environment: 'node',
    cache: false,
  },
};
