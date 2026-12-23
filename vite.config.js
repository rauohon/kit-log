import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';

// Dev: `npm run dev:server` (4610) + `npm run dev:web` (5173, proxies /api).
// Prod: `npm run build` → web/dist, served by the Node server on 4610.
export default defineConfig({
  root: 'web',
  plugins: [vue()],
  server: {
    port: 5173,
    proxy: { '/api': 'http://127.0.0.1:4610' },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    chunkSizeWarningLimit: 2000, // pdf.js worker is ~1.3MB; local app, no network cost
  },
});
