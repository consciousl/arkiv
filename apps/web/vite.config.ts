import react from '@vitejs/plugin-react';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

const sharedEntry = fileURLToPath(new URL('../../packages/shared/src/index.ts', import.meta.url));
const backendTarget = `http://127.0.0.1:${process.env.SERVER_PORT ?? 3000}`;

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      // 开发/构建直接消费共享 TS 源码，无需先构建 @arkiv/shared
      '@arkiv/shared': sharedEntry,
    },
  },
  server: {
    host: '127.0.0.1',
    port: Number(process.env.WEB_PORT ?? 5173),
    strictPort: true,
    proxy: {
      '/api': { target: backendTarget, changeOrigin: false },
      '/health': { target: backendTarget, changeOrigin: false },
    },
  },
});
