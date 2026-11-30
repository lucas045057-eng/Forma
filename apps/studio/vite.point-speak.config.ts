// The only frontend build for the 边说边指 trial: a single HTML entry that imports nothing from the Studio workbench.
// Dev: /api/* is proxied to the local same-origin API server (scripts/point-speak/dev-server.mjs, T05).
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

const api = process.env.POINT_SPEAK_API_ORIGIN ?? 'http://127.0.0.1:3101';

export default defineConfig({
  plugins: [react()],
  build: {
    outDir: path.resolve(here, '../../dist/point-speak'),
    emptyOutDir: true,
    rollupOptions: { input: { index: path.resolve(here, 'point-speak.html') } },
  },
  server: {
    host: '127.0.0.1', port: Number(process.env.POINT_SPEAK_PORT ?? 5190), strictPort: true,
    proxy: { '/api': { target: api } },
  },
});
