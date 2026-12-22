import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { defineConfig, type Plugin, type PluginOption } from 'vite';
import preact from '@preact/preset-vite';
import {
  LEGACY_REDIRECT_SPECS,
  renderLegacyRedirectHtml,
  type LegacyRedirectSpec,
} from './web/router/legacyRedirects.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = __dirname;

const STATIC_PREFIXES = ['/assets/', '/observatory/data/', '/examples/'];
const STATIC_ROOT_FILES = new Set([
  '/manifest.webmanifest',
  '/genggui.webmanifest',
  '/sw-genggui.js',
]);

const LEGACY_REDIRECT_MAP = new Map<string, LegacyRedirectSpec>();
for (const spec of LEGACY_REDIRECT_SPECS) {
  LEGACY_REDIRECT_MAP.set('/' + spec.filename, spec);
  if (spec.filename === 'observatory/index.html') {
    LEGACY_REDIRECT_MAP.set('/observatory/', spec);
  }
}

const MIME_TYPES: Record<string, string> = {
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
};

function getContentType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  return MIME_TYPES[ext] ?? 'application/octet-stream';
}

function createStaticMiddleware() {
  return (req: IncomingMessage, res: ServerResponse, next: () => void) => {
    const rawUrl = req.url ?? '/';
    const pathname = decodeURIComponent(rawUrl.split('?')[0] ?? '/');

    const redirectSpec = LEGACY_REDIRECT_MAP.get(pathname);
    if (redirectSpec) {
      res.statusCode = 200;
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end(renderLegacyRedirectHtml(redirectSpec));
      return;
    }

    const isAllowed =
      STATIC_ROOT_FILES.has(pathname) ||
      STATIC_PREFIXES.some((prefix) => pathname.startsWith(prefix));

    if (!isAllowed) {
      next();
      return;
    }

    const relPath = pathname.replace(/^\/+/, '');
    const resolved = path.resolve(repoRoot, relPath);
    if (!resolved.startsWith(repoRoot + path.sep)) {
      res.statusCode = 403;
      res.end('Forbidden');
      return;
    }

    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
      next();
      return;
    }

    res.statusCode = 200;
    res.setHeader('Content-Type', getContentType(resolved));
    fs.createReadStream(resolved).pipe(res);
  };
}

function repoStaticPlugin(): Plugin {
  const outDir = path.resolve(repoRoot, 'dist');

  return {
    name: 'candle-ledger-repo-static',
    configureServer(server) {
      server.middlewares.use(createStaticMiddleware());
    },
    configurePreviewServer(server) {
      server.middlewares.use(createStaticMiddleware());
    },
    closeBundle() {
      const filesToCopy: string[] = [
        'assets/favicon.svg',
        'manifest.webmanifest',
        'genggui.webmanifest',
        'sw-genggui.js',
      ];
      const pwaDir = path.join(repoRoot, 'assets', 'pwa');
      if (fs.existsSync(pwaDir)) {
        for (const entry of fs.readdirSync(pwaDir)) {
          if (entry.toLowerCase().endsWith('.png')) {
            filesToCopy.push(path.join('assets', 'pwa', entry));
          }
        }
      }

      for (const rel of filesToCopy) {
        if (rel.replace(/\\/g, '/') === 'assets/vendor/tailwindcss-3.4.17.js') {
          continue;
        }
        const src = path.join(repoRoot, rel);
        if (!fs.existsSync(src)) continue;
        const dst = path.join(outDir, rel);
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.copyFileSync(src, dst);
      }

      for (const spec of LEGACY_REDIRECT_SPECS) {
        const html = renderLegacyRedirectHtml(spec);
        const dst = path.join(outDir, spec.filename);
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.writeFileSync(dst, html, 'utf8');
      }
    },
  };
}

export default defineConfig({
  root: path.resolve(repoRoot, 'web'),
  base: './',
  publicDir: false,
  plugins: [preact() as unknown as PluginOption, repoStaticPlugin()],
  resolve: {
    alias: {
      '@web': path.resolve(repoRoot, 'web'),
      '@src': path.resolve(repoRoot, 'src'),
    },
  },
  server: {
    port: 5173,
    fs: {
      allow: [repoRoot],
    },
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:8080',
        changeOrigin: true,
      },
    },
  },
  build: {
    outDir: path.resolve(repoRoot, 'dist'),
    emptyOutDir: true,
    target: 'es2022',
    rollupOptions: {
      input: {
        index: path.resolve(repoRoot, 'web', 'index.html'),
        replay: path.resolve(repoRoot, 'web', 'replay.html'),
      },
    },
  },
  worker: {
    format: 'es',
  },
});
