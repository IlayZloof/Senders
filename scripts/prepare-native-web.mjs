#!/usr/bin/env node
/**
 * dist/ (the website build) -> native-web/ (what Capacitor bundles into the iOS/Android app,
 * capacitor.config.ts webDir). Run after `npm run build:dev|build:prod`:
 *
 *   node scripts/prepare-native-web.mjs [distDir] [outDir]
 *
 * Left out (web-only):
 *   sw.js, manifest.webmanifest   no service worker / PWA install inside the app (js/ui.js also skips
 *                                 the registration when Capacitor.isNativePlatform())
 *   _headers                      Cloudflare static-asset headers
 *   *.map                         source maps
 *
 * Kept, but downscaled: images/spots/** and images/hero/**. The spot photos are app content (seed
 * spots in data/seed-spots.json point at /images/spots/...; they are not served from anywhere else
 * than this same site), so they must stay in the app for the spot pages to work offline and without
 * rewriting every image URL. The originals are camera-size (88 MB, up to 7008 px / 14 MB per file);
 * the app gets copies at most MAX_EDGE px on the long edge, which keeps the app small. If sharp is not
 * available the originals are copied as they are (the size check below then tells you).
 *
 * Kept as they are: the legal pages (privacy, terms, support, delete-account, en/...), so the app can
 * show them offline; App Store fields point at the website URLs (docs/native-apps.md).
 */
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const EXCLUDED_FILES = ['sw.js', 'manifest.webmanifest', '_headers', '_redirects'];
const RESIZE_DIRS = ['images/spots', 'images/hero'];
const MAX_EDGE = 1600;
/** Generous ceiling; the app with downscaled photos is ~20 MB. Catches originals sneaking back in. */
export const MAX_BYTES = 60 * 1024 * 1024;

/** True when a path relative to dist/ (forward slashes) stays out of the app. */
export function excluded(rel) {
  const path = rel.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!path.includes('/') && EXCLUDED_FILES.includes(path)) return true;
  if (path.endsWith('.map')) return true;
  return false;
}

/** True for images that get a downscaled copy instead of the original. */
export function resized(rel) {
  const path = rel.replace(/\\/g, '/').replace(/^\/+/, '');
  return RESIZE_DIRS.some((d) => path.startsWith(`${d}/`)) && /\.(jpe?g|png|webp)$/i.test(path);
}

function sizeOf(dir) {
  let total = 0;
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    const st = statSync(path);
    total += st.isDirectory() ? sizeOf(path) : st.size;
  }
  return total;
}

function filesUnder(dir, base = dir) {
  return readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry);
    return statSync(path).isDirectory() ? filesUnder(path, base) : [relative(base, path).split(sep).join('/')];
  });
}

async function loadSharp() {
  try {
    return (await import('sharp')).default;
  } catch {
    return null;
  }
}

async function downscale(sharp, src, dest) {
  mkdirSync(dirname(dest), { recursive: true });
  if (!sharp) {
    cpSync(src, dest);
    return;
  }
  const img = sharp(src, { failOn: 'none' }).rotate();
  const meta = await img.metadata();
  const big = Math.max(meta.width || 0, meta.height || 0) > MAX_EDGE;
  if (!big && statSync(src).size < 400 * 1024) {
    cpSync(src, dest);
    return;
  }
  let pipe = img.resize({ width: MAX_EDGE, height: MAX_EDGE, fit: 'inside', withoutEnlargement: true });
  const ext = src.toLowerCase().split('.').pop();
  if (ext === 'png') pipe = pipe.png({ compressionLevel: 9, palette: true, quality: 85 });
  else if (ext === 'webp') pipe = pipe.webp({ quality: 80 });
  else pipe = pipe.jpeg({ quality: 78, mozjpeg: true });
  writeFileSync(dest, await pipe.toBuffer());
}

export async function prepare(distDir, outDir) {
  if (!existsSync(join(distDir, 'index.html'))) throw new Error(`${distDir}/index.html missing: run npm run build first`);
  rmSync(outDir, { recursive: true, force: true });
  cpSync(distDir, outDir, {
    recursive: true,
    filter: (src) => {
      const rel = relative(distDir, src).split(sep).join('/');
      return rel === '' || (!excluded(rel) && !resized(rel));
    },
  });
  const sharp = await loadSharp();
  if (!sharp) console.warn('prepare-native-web: sharp not available, copying spot photos at full size');
  const images = filesUnder(distDir).filter((rel) => resized(rel) && !excluded(rel));
  for (const rel of images) await downscale(sharp, join(distDir, rel), join(outDir, rel));
  const bytes = sizeOf(outDir);
  if (bytes > MAX_BYTES) throw new Error(`${outDir} is ${(bytes / 1e6).toFixed(1)} MB (> ${MAX_BYTES / 1e6} MB): something web-only or full-size is being bundled`);
  return { bytes, images: images.length };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = resolve(import.meta.dirname, '..');
  const dist = resolve(process.argv[2] ?? join(root, 'dist'));
  const out = resolve(process.argv[3] ?? join(root, 'native-web'));
  const { bytes, images } = await prepare(dist, out);
  console.log(`native-web ready: ${out} (${(bytes / 1e6).toFixed(1)} MB, ${images} photos downscaled, no sw.js/manifest/_headers)`);
}
