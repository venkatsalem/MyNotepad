import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';

/**
 * Injects a Content-Security-Policy meta tag. Production builds allow only
 * the app's own scripts; the dev server additionally needs the inline React
 * refresh preamble and the HMR websocket.
 */
function contentSecurityPolicy(): Plugin {
  let isDev = false;
  return {
    name: 'mynotepad-csp',
    configResolved(config) {
      isDev = config.command === 'serve';
    },
    transformIndexHtml() {
      const directives = [
        "default-src 'self'",
        isDev ? "script-src 'self' 'unsafe-inline'" : "script-src 'self'",
        "style-src 'self' 'unsafe-inline'",
        "img-src 'self' data: blob:",
        "font-src 'self' data:",
        "worker-src 'self' blob:",
        isDev
          ? "connect-src 'self' ws://localhost:5174 http://localhost:5174"
          : "connect-src 'self'",
        "object-src 'none'",
        "base-uri 'none'",
        "form-action 'none'"
      ];
      return [
        {
          tag: 'meta',
          attrs: {
            'http-equiv': 'Content-Security-Policy',
            content: directives.join('; ')
          },
          injectTo: 'head-prepend'
        }
      ];
    }
  };
}

export default defineConfig({
  plugins: [react(), contentSecurityPolicy()],
  base: './',
  build: {
    outDir: 'dist',
    emptyOutDir: true
  },
  server: {
    port: 5174,
    strictPort: true
  }
});
