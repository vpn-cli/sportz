import path from 'path';
import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, '.', '');
  const port = Number(env.VITE_DEV_PORT || 3000);
  // Only this PC. To test on a phone, set VITE_DEV_HOST=0.0.0.0 for that time.
  const host = env.VITE_DEV_HOST || '127.0.0.1';
  return {
    server: {
      port,
      host,
    },
    plugins: [react()],
    resolve: {
      alias: {
        '@': path.resolve(__dirname, '.'),
      }
    }
  };
});
