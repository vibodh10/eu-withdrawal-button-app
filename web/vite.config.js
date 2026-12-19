import { createLogger, defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Vite's development proxy includes req.url and the exception stack in
// connection failures. Keep compiler diagnostics separate from proxy traffic.
const logger = createLogger();
const buildError = logger.error;
logger.error = (message, options) => {
  if (/(?:http|ws) proxy (?:socket )?error:/i.test(message)) {
    return buildError(JSON.stringify({ level: "error", event: "dev.proxy.failed" }));
  }
  return buildError(message, options);
};

export default defineConfig({
  customLogger: logger,
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      '/admin': 'http://localhost:3000',
      '/billing': 'http://localhost:3000',
      '/public': 'http://localhost:3000',
      '/dev': 'http://localhost:3000'
    }
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true
  }
});
