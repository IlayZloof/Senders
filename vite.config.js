import { existsSync, readFileSync, writeFileSync } from 'fs';
import { resolve } from 'path';
import { defineConfig, loadEnv } from 'vite';

// Single source of truth for the site version: "version" in package.json.
const pkg = JSON.parse(readFileSync(resolve(__dirname, 'package.json'), 'utf8'));
const APP_VERSION = pkg.version;

/**
 * Environment config (docs/native-apps.md "Environments"): config/dev.env or config/prod.env, by
 * Vite mode. `vite` (development) and `--mode dev` -> dev; `vite build` (production) and
 * `--mode prod` -> prod. Priority, highest first: real environment variables, root .env* files
 * (CI writes .env.local from GitHub secrets), config/<env>.env. Only VITE_* keys are used.
 */
export function configEnvName(mode) {
  return mode === 'dev' || mode === 'development' ? 'dev' : 'prod';
}

export function parseEnvFile(text) {
  const out = {};
  for (const line of String(text).split('\n')) {
    const m = /^([A-Z_][A-Z0-9_]*)=(.*)$/.exec(line.trim());
    if (m) out[m[1]] = m[2].trim();
  }
  return out;
}

function applyConfigEnv(mode) {
  const name = configEnvName(mode);
  const file = resolve(__dirname, `config/${name}.env`);
  if (!existsSync(file)) return name;
  const fromConfig = parseEnvFile(readFileSync(file, 'utf8'));
  // process.env + root .env, .env.local, .env.[mode], .env.[mode].local
  const overrides = loadEnv(mode, __dirname, 'VITE_');
  for (const [key, value] of Object.entries(fromConfig)) {
    if (!key.startsWith('VITE_')) continue;
    if (overrides[key] === undefined || overrides[key] === '') process.env[key] = value;
  }
  return name;
}

/** Publishes /version.json in the build and on the dev/preview server. */
function versionJsonPlugin() {
  const body = () =>
    JSON.stringify(
      {
        version: APP_VERSION,
        commit: process.env.GITHUB_SHA || null,
        builtAt: new Date().toISOString(),
      },
      null,
      2
    ) + '\n';
  const serve = (server) => {
    server.middlewares.use('/version.json', (_req, res) => {
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache');
      res.end(body());
    });
  };
  return {
    name: 'senders-version-json',
    configureServer: serve,
    generateBundle() {
      this.emitFile({ type: 'asset', fileName: 'version.json', source: body() });
    },
  };
}

/**
 * Search indexing (docs/native-apps.md "Indexing"): VITE_NOINDEX=true (config/dev.env) keeps the
 * source's noindex everywhere (robots meta in every page + X-Robots-Tag in public/_headers).
 * Otherwise (prod) public pages become indexable: the robots meta is removed except on PRIVATE_PAGES,
 * the X-Robots-Tag block is dropped from _headers, and robots.txt allows crawling.
 */
export const PRIVATE_PAGES = ['admin.html', 'users.html', 'login.html', 'waiting.html', 'edit-profile.html', 'add-spot.html'];
const ROBOTS_META = /^[ \t]*<meta name="robots"[^>]*>[ \t]*\r?\n?/m;

export function isNoindex(env = process.env) {
  return String(env.VITE_NOINDEX || '') === 'true';
}

export function robotsMetaHtml(html, { noindex, file }) {
  if (noindex || PRIVATE_PAGES.includes(String(file || '').split(/[\\/]/).pop())) return html;
  return html.replace(ROBOTS_META, '');
}

export function indexableHeaders(text) {
  return text.replace(/^\/\*\r?\n[ \t]+X-Robots-Tag:[^\n]*\n(\r?\n)?/m, '');
}

export function robotsTxt(noindex) {
  // Dev stays crawlable so crawlers can see the noindex (a robots.txt block would hide it).
  return noindex
    ? 'User-agent: *\nAllow: /\n'
    : `User-agent: *\nAllow: /\n${PRIVATE_PAGES.map((p) => `Disallow: /${p.replace(/\.html$/, '')}`).join('\n')}\n`;
}

function robotsPlugin() {
  let outDir = '';
  return {
    name: 'senders-robots',
    configResolved(config) {
      outDir = resolve(config.root, config.build.outDir);
    },
    transformIndexHtml: {
      order: 'post',
      handler(html, ctx) {
        return robotsMetaHtml(html, { noindex: isNoindex(), file: ctx.filename });
      },
    },
    generateBundle() {
      this.emitFile({ type: 'asset', fileName: 'robots.txt', source: robotsTxt(isNoindex()) });
    },
    closeBundle() {
      const file = resolve(outDir, '_headers');
      if (isNoindex() || !existsSync(file)) return;
      writeFileSync(file, indexableHeaders(readFileSync(file, 'utf8')));
    },
  };
}

export default defineConfig(({ mode }) => {
  applyConfigEnv(mode);
  return {
    define: {
      __APP_VERSION__: JSON.stringify(APP_VERSION),
    },
    plugins: [versionJsonPlugin(), robotsPlugin()],
    build: {
      // Older iPhones (iOS 14/15 Safari, incl. the WhatsApp in-app browser) must
      // be able to parse every bundle; one syntax error = blank page.
      target: ['es2019', 'safari14'],
      cssTarget: ['safari14'],
      rollupOptions: {
        input: {
          main: resolve(__dirname, 'index.html'),
          map: resolve(__dirname, 'map.html'),
          spot: resolve(__dirname, 'spot.html'),
          profile: resolve(__dirname, 'profile.html'),
          editProfile: resolve(__dirname, 'edit-profile.html'),
          login: resolve(__dirname, 'login.html'),
          waiting: resolve(__dirname, 'waiting.html'),
          addSpot: resolve(__dirname, 'add-spot.html'),
          admin: resolve(__dirname, 'admin.html'),
          users: resolve(__dirname, 'users.html'),
          safety: resolve(__dirname, 'safety.html'),
          privacy: resolve(__dirname, 'privacy.html'),
          terms: resolve(__dirname, 'terms.html'),
          support: resolve(__dirname, 'support.html'),
          deleteAccount: resolve(__dirname, 'delete-account.html'),
          enPrivacy: resolve(__dirname, 'en/privacy.html'),
          enTerms: resolve(__dirname, 'en/terms.html'),
          enSupport: resolve(__dirname, 'en/support.html'),
          enDeleteAccount: resolve(__dirname, 'en/delete-account.html'),
          faq: resolve(__dirname, 'faq.html'),
          community: resolve(__dirname, 'community.html'),
          about: resolve(__dirname, 'about.html'),
          contact: resolve(__dirname, 'contact.html'),
          reels: resolve(__dirname, 'reels.html'),
        },
      },
    },
    server: {
      open: '/index.html',
    },
  };
});
