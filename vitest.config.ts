import { configDefaults, defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // 导出的技能副本可能包含独立的 node:test 脚本，不能当作 Vitest 套件执行。
    exclude: [...configDefaults.exclude, 'output/**'],
  },
});
