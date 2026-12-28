import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['test/**/*.test.ts'],
    // 集成测试共用本机 MySQL 与本地端口，串行执行保证稳定且便于按命名空间清理
    fileParallelism: false,
    testTimeout: 30000,
    hookTimeout: 120000,
  },
});
