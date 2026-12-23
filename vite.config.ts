import { defineConfig } from 'vite';

export default defineConfig({
  base: './', // served from v4.io/nopurge/
  server: { port: 5177 },
  worker: { format: 'es' },
  build: { target: 'es2022' },
});
