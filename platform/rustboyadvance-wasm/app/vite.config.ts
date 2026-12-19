import { execSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, type Plugin } from 'vite';

const configDir = dirname(fileURLToPath(import.meta.url));

function resolveBuildMetadata(): { version: string; gitSha: string } {
  let version = '0.0.0';
  try {
    const pkg = JSON.parse(readFileSync(join(configDir, 'package.json'), 'utf-8')) as {
      version?: string;
    };
    if (pkg.version) version = pkg.version;
  } catch {
    // Fallback to default version
  }
  let gitSha = 'unknown';
  try {
    gitSha = execSync('git rev-parse --short HEAD', { cwd: configDir, encoding: 'utf-8' }).trim();
  } catch {
    // Fallback when built outside git checkout
  }
  return { version, gitSha };
}

const buildMeta = resolveBuildMetadata();

function walkDir(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      results.push(...walkDir(full));
    } else if (stat.isFile()) {
      results.push(full);
    }
  }
  return results.sort();
}

function buildServiceWorkerSource(cacheName: string, precacheUrls: string[]): string {
  return `// Auto-generated offline PWA Service Worker for RustBoyAdvance
const CACHE_NAME = ${JSON.stringify(cacheName)};
const PRECACHE_URLS = ${JSON.stringify(precacheUrls, null, 2)};

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => {
        const scopedUrls = PRECACHE_URLS.map((u) => new URL(u, self.registration.scope).href);
        return cache.addAll(scopedUrls);
      })
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key.startsWith('rba-pwa-') && key !== CACHE_NAME)
            .map((key) => caches.delete(key)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  const scopeUrl = new URL(self.registration.scope);
  if (!url.pathname.startsWith(scopeUrl.pathname)) return;

  const isNavigation = request.mode === 'navigate';
  const isImmutableAsset = url.pathname.includes('/assets/');

  if (isNavigation) {
    event.respondWith(
      fetch(request)
        .then((response) => {
          if (response.ok) {
            const copy = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
          }
          return response;
        })
        .catch(() =>
          caches.match(request).then((cached) => {
            if (cached) return cached;
            return caches.match(new URL('./index.html', self.registration.scope).href);
          }),
        ),
    );
    return;
  }

  if (isImmutableAsset) {
    event.respondWith(
      caches.match(request).then(
        (cached) =>
          cached ||
          fetch(request).then((response) => {
            if (response.ok) {
              const copy = response.clone();
              caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
            }
            return response;
          }),
      ),
    );
    return;
  }

  event.respondWith(
    fetch(request)
      .then((response) => {
        if (response.ok) {
          const copy = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
        }
        return response;
      })
      .catch(() => caches.match(request)),
  );
});
`;
}

function pwaServiceWorkerPlugin(): Plugin {
  let outDir = 'dist';
  return {
    name: 'rba-pwa-service-worker',
    apply: 'build',
    configResolved(config) {
      outDir = resolve(config.root, config.build.outDir);
    },
    writeBundle() {
      const files = walkDir(outDir).filter((file) => !file.endsWith('/sw.js'));
      const hash = createHash('sha256');
      const precacheUrls: string[] = ['./'];

      for (const file of files) {
        const rel = relative(outDir, file).split('\\').join('/');
        hash.update(rel);
        hash.update(readFileSync(file));
        precacheUrls.push(`./${rel}`);
      }

      const cacheName = `rba-pwa-${hash.digest('hex').slice(0, 12)}`;
      const swCode = buildServiceWorkerSource(cacheName, precacheUrls);
      writeFileSync(join(outDir, 'sw.js'), swCode, 'utf-8');
    },
  };
}

export default defineConfig({
  base: './',
  define: {
    __APP_VERSION__: JSON.stringify(buildMeta.version),
    __GIT_SHA__: JSON.stringify(buildMeta.gitSha),
  },
  server: {
    fs: {
      allow: [resolve(configDir, '..')],
    },
  },
  build: {
    target: 'es2022',
    outDir: 'dist',
    assetsInlineLimit: 0,
  },
  plugins: [pwaServiceWorkerPlugin()],
});
