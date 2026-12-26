import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// T-0.7 会在此加入指向 NestJS 后端的 dev proxy（前后端联调通道）。
export default defineConfig({
  plugins: [react()],
  server: {
    host: '127.0.0.1',
    port: Number(process.env.WEB_PORT ?? 5173),
    strictPort: true,
  },
});
