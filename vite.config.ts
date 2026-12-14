import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import netlify from '@netlify/vite-plugin';

const root = fileURLToPath(new URL('.', import.meta.url));

/**
 * Dev only: serve /api/* in-process through the exact same `handleApi` the Netlify Function uses.
 * The Netlify functions emulator re-bundles on each request (7 to 17 s here), which makes the UI unusable.
 * `@netlify/vite-plugin` stays enabled for environment variables, AI Gateway and Netlify Database emulation.
 * Set WT_DEV_NETLIFY_FUNCTIONS=1 to use the emulator instead (or run `npm run dev:netlify`).
 */
function apiInProcess(): Plugin {
  return {
    name: 'wt-api-in-process',
    apply: 'serve',
    configureServer(server) {
      // Dev only: the production CSP (dist/_headers, read by the Netlify emulation if a build exists) would block Vite's inline HMR preamble.
      server.middlewares.use((_req, res, next) => {
        const set = res.setHeader.bind(res);
        res.setHeader = ((k: string, v: never) => (k.toLowerCase() === 'content-security-policy' ? res : set(k, v))) as typeof res.setHeader;
        next();
      });
      if (process.env.WT_DEV_NETLIFY_FUNCTIONS === '1') return;
      server.middlewares.use(async (req, res, next) => {
        if (!req.url?.startsWith('/api/')) return next();
        try {
          const mod = (await server.ssrLoadModule('/server/api/router.ts')) as typeof import('./server/api/router.ts');
          const origin = `http://${req.headers.host ?? 'localhost'}`;
          const hasBody = req.method !== 'GET' && req.method !== 'HEAD';
          const headers = new Headers();
          for (const [k, v] of Object.entries(req.headers)) if (v !== undefined) headers.set(k, Array.isArray(v) ? v.join(', ') : v);
          const abort = new AbortController();
          res.on('close', () => abort.abort());
          const request = new Request(origin + req.url, { method: req.method, headers, body: hasBody ? (Readable.toWeb(req) as unknown as ReadableStream) : undefined, duplex: 'half', signal: abort.signal } as RequestInit);
          const response = await mod.handleApi(request);
          res.statusCode = response.status;
          response.headers.forEach((v, k) => res.setHeader(k, v));
          if (!response.body) return res.end();
          const reader = response.body.getReader();
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            res.write(value);
          }
          res.end();
        } catch (err) {
          console.error('[wt-api]', err);
          if (!res.headersSent) res.statusCode = 500;
          res.end(JSON.stringify({ error: { code: 'DEV_SERVER_ERROR', message: String((err as Error).message) } }));
        }
      });
    },
  };
}

/** Production only: Netlify `_headers` (security headers + CSP). Not emitted in dev, where Vite needs inline scripts. */
function securityHeaders(): Plugin {
  const body = `/*\n  X-Content-Type-Options: nosniff\n  X-Frame-Options: DENY\n  Referrer-Policy: same-origin\n  Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'\n`;
  return {
    name: 'wt-security-headers',
    apply: 'build',
    generateBundle() {
      this.emitFile({ type: 'asset', fileName: '_headers', source: body });
    },
  };
}

export default defineConfig({
  plugins: [apiInProcess(), securityHeaders(), react(), tailwindcss(), netlify({ edgeFunctions: { enabled: false }, geolocation: { enabled: false }, headers: { enabled: false }, blobs: { enabled: false }, images: { enabled: false } })],
  resolve: {
    alias: {
      '@shared': `${root}shared`,
      '@server': `${root}server`,
    },
  },
  // Fonts are always emitted as files: the production CSP (default-src 'self') blocks data: font URLs.
  build: { sourcemap: true, assetsInlineLimit: (file: string) => (/\.(woff2?|ttf|otf)$/i.test(file) ? false : undefined) },
});
