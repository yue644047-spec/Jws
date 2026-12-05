import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';

function postHmrTelemetry(payload: {
  kind: 'connected' | 'update' | 'full-reload' | 'error';
  summary: string;
  modules: string[];
  durationMs?: number;
}) {
  const target = process.env.JWS_HMR_TARGET;
  const secret = process.env.JWS_HMR_SECRET;
  if (!target || !secret) return;
  void fetch(`${target}/api/hmr-telemetry`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-jws-hmr-secret': secret,
    },
    body: JSON.stringify(payload),
  }).catch(() => {});
}

function jwsHmrTelemetryPlugin(): Plugin {
  return {
    name: 'jws-hmr-telemetry',
    apply: 'serve',
    configureServer() {
      postHmrTelemetry({
        kind: 'connected',
        summary: 'Vite HMR 引擎已就绪，修改前端代码将实时热替换',
        modules: [],
      });
    },
    handleHotUpdate(ctx) {
      const start = Date.now();
      const normalized = ctx.file.replace(/\\/gu, '/');
      const rel = normalized.includes('/workbench/frontend/')
        ? normalized.slice(normalized.indexOf('/workbench/frontend/') + '/workbench/frontend/'.length)
        : normalized;
      const isFullReload = ctx.modules.length === 0;
      const modules = ctx.modules
        .map(m => (m.file ?? m.url ?? '').replace(/\\/gu, '/'))
        .map(p => (p.includes('/workbench/frontend/') ? p.slice(p.indexOf('/workbench/frontend/') + 20) : p))
        .filter(Boolean);

      postHmrTelemetry({
        kind: isFullReload ? 'full-reload' : 'update',
        summary: isFullReload ? `整页热重载: ${rel}` : `热替换模块: ${rel}`,
        modules: modules.length ? modules : [rel],
        durationMs: Math.max(1, Date.now() - start),
      });
    },
  };
}

export default defineConfig({
  plugins: [react(), jwsHmrTelemetryPlugin()],
  server: {
    strictPort: true,
    fs: { strict: true },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
  },
});
