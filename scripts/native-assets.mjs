#!/usr/bin/env node
/**
 * App icons + splash screens for ios/ and android/, from the website's icon
 * (public/icons/icon-512.png, the one in public/manifest.webmanifest). Run by hand when the logo
 * changes, then commit the PNGs: `node scripts/native-assets.mjs` (uses sharp, already in
 * node_modules via wrangler).
 *
 * The source is 512 px with white rounded corners baked in, so it is cropped a little (CROP) to drop
 * the corners (iOS and Android round the icon themselves) and upscaled for the 1024 px App Store
 * icon. TODO(design): replace with a 1024 px square master without rounded corners for a sharper
 * App Store icon (docs/native-apps.md "Icons").
 * - iOS AppIcon: the single 1024 px universal icon (Capacitor 9 template), opaque.
 * - Android: adaptive icon (mipmap-anydpi-v26) = the photo as foreground at 86 dp of the 108 dp
 *   canvas (the visible 72 dp mask stays inside it) on the brand background; legacy square + round
 *   PNGs for every density.
 * Splash screens: the icon centred on the app background (#0e1318, manifest background_color).
 */
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import sharp from 'sharp';

const root = resolve(import.meta.dirname, '..');
export const BRAND_BG = '#0e1318';
const SOURCE = join(root, 'public/icons/icon-512.png');
const CROP = 14; // px of the 512 source on each side: removes the baked-in rounded corners

const srcMeta = await sharp(SOURCE).metadata();
const square = await sharp(SOURCE)
  .extract({ left: CROP, top: CROP, width: srcMeta.width - 2 * CROP, height: srcMeta.height - 2 * CROP })
  .flatten({ background: BRAND_BG })
  .removeAlpha()
  .png()
  .toBuffer();

const iconAt = (px) => sharp(square).resize(px, px, { kernel: 'lanczos3' }).png();

async function write(path, pipeline) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, await pipeline.toBuffer());
}

async function splash(width, height) {
  const inner = Math.round(Math.min(width, height) * 0.28);
  const radius = Math.round(inner * 0.22);
  const mask = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${inner}" height="${inner}"><rect width="${inner}" height="${inner}" rx="${radius}" fill="#fff"/></svg>`);
  const mark = await sharp(await iconAt(inner).toBuffer()).ensureAlpha().composite([{ input: mask, blend: 'dest-in' }]).png().toBuffer();
  const flat = await sharp({ create: { width, height, channels: 3, background: BRAND_BG } })
    .composite([{ input: mark, gravity: 'centre' }])
    .png()
    .toBuffer();
  return sharp(flat).flatten({ background: BRAND_BG }).removeAlpha().png();
}

// ---- iOS AppIcon (single 1024 universal icon, file name from the Capacitor template) ----
const appiconset = join(root, 'ios/App/App/Assets.xcassets/AppIcon.appiconset');
await write(join(appiconset, 'AppIcon-512@2x.png'), iconAt(1024));

// ---- Android launcher icons ----
const res = join(root, 'android/app/src/main/res');
const DENSITIES = { mdpi: 1, hdpi: 1.5, xhdpi: 2, xxhdpi: 3, xxxhdpi: 4 };
for (const [density, scale] of Object.entries(DENSITIES)) {
  const dir = join(res, `mipmap-${density}`);
  const adaptive = Math.round(108 * scale);
  const inner = Math.round(86 * scale);
  const fg = await iconAt(inner).toBuffer();
  await write(
    join(dir, 'ic_launcher_foreground.png'),
    sharp({ create: { width: adaptive, height: adaptive, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
      .composite([{ input: fg, gravity: 'centre' }])
      .png(),
  );
  await write(
    join(dir, 'ic_launcher_background.png'),
    sharp({ create: { width: adaptive, height: adaptive, channels: 3, background: BRAND_BG } }).png(),
  );
  // Legacy (pre-Android 8) icons: rounded square + round.
  const legacy = Math.round(48 * scale);
  const r = Math.round(legacy * 0.12);
  const rounded = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${legacy}" height="${legacy}"><rect width="${legacy}" height="${legacy}" rx="${r}" fill="#fff"/></svg>`);
  const circle = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${legacy}" height="${legacy}"><circle cx="${legacy / 2}" cy="${legacy / 2}" r="${legacy / 2}" fill="#fff"/></svg>`);
  const legacyIcon = await sharp(await iconAt(legacy).toBuffer()).ensureAlpha().png().toBuffer();
  await write(join(dir, 'ic_launcher.png'), sharp(legacyIcon).composite([{ input: rounded, blend: 'dest-in' }]).png());
  await write(join(dir, 'ic_launcher_round.png'), sharp(legacyIcon).composite([{ input: circle, blend: 'dest-in' }]).png());
}
const adaptiveXml = `<?xml version="1.0" encoding="utf-8"?>
<adaptive-icon xmlns:android="http://schemas.android.com/apk/res/android">
    <background android:drawable="@mipmap/ic_launcher_background"/>
    <foreground android:drawable="@mipmap/ic_launcher_foreground"/>
</adaptive-icon>
`;
mkdirSync(join(res, 'mipmap-anydpi-v26'), { recursive: true });
writeFileSync(join(res, 'mipmap-anydpi-v26/ic_launcher.xml'), adaptiveXml);
writeFileSync(join(res, 'mipmap-anydpi-v26/ic_launcher_round.xml'), adaptiveXml);
writeFileSync(
  join(res, 'values/ic_launcher_background.xml'),
  `<?xml version="1.0" encoding="utf-8"?>\n<resources>\n    <color name="ic_launcher_background">${BRAND_BG.toUpperCase()}</color>\n</resources>\n`,
);

// ---- iOS splash ----
const iosSplash = join(root, 'ios/App/App/Assets.xcassets/Splash.imageset');
for (const name of ['splash-2732x2732.png', 'splash-2732x2732-1.png', 'splash-2732x2732-2.png']) {
  await write(join(iosSplash, name), await splash(2732, 2732));
}

// ---- Android splash: same sizes Capacitor generated ----
for (const dir of readdirSync(res).filter((d) => d.startsWith('drawable'))) {
  const file = join(res, dir, 'splash.png');
  let meta;
  try {
    meta = await sharp(file).metadata();
  } catch {
    continue;
  }
  await write(file, await splash(meta.width, meta.height));
}
console.log('native icons + splash written');
