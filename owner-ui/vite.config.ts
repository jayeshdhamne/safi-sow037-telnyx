import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Built files go to owner-ui/dist and are served by the telephony service at "/".
// `npm run dev` proxies /api to a locally running telephony service.
export default defineConfig({
  plugins: [react()],
  server: { proxy: { '/api': 'http://127.0.0.1:3000' } },
  build: { outDir: 'dist', sourcemap: false },
});
