import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEVICE_LANG_KEY, LANG_KEY, STRINGS, dirFor, legalHref, normalizeLang, readLang, resolveLang, syncDeviceLang,
} from '../js/i18n.js';

function memoryStorage() {
  const m = new Map();
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => m.set(k, String(v)),
    removeItem: (k) => m.delete(k),
    clear: () => m.clear(),
  };
}

describe('language resolution', () => {
  it('normalizes he / iw / he-IL to he and everything else to en', () => {
    for (const c of ['he', 'iw', 'he-IL', 'HE_il', 'iw-IL']) expect(normalizeLang(c)).toBe('he');
    for (const c of ['en', 'en-US', 'fr', 'ar', 'ru-RU', 'hel']) expect(normalizeLang(c)).toBe('en');
    expect(normalizeLang('')).toBe(null);
    expect(normalizeLang(undefined)).toBe(null);
  });

  it('saved choice > device language > fallback (en)', () => {
    expect(resolveLang({ saved: 'en', device: 'he-IL' })).toBe('en');
    expect(resolveLang({ saved: 'he', device: 'en-US' })).toBe('he');
    expect(resolveLang({ saved: null, device: 'he-IL' })).toBe('he');
    expect(resolveLang({ saved: 'xx', device: 'iw' })).toBe('he');
    expect(resolveLang({ saved: null, device: 'fr' })).toBe('en');
    expect(resolveLang({ saved: null, device: ['', 'he'] })).toBe('he');
    expect(resolveLang({})).toBe('en');
    expect(resolveLang({ device: [] })).toBe('en');
  });

  it('dir follows the language', () => {
    expect(dirFor('he')).toBe('rtl');
    expect(dirFor('en')).toBe('ltr');
  });

  it('legal pages: the file matching the language', () => {
    expect(legalHref('privacy', 'he')).toBe('/privacy.html');
    expect(legalHref('privacy', 'en')).toBe('/en/privacy.html');
    expect(legalHref('/en/terms.html', 'he')).toBe('/terms.html');
    expect(legalHref('delete-account.html', 'en')).toBe('/en/delete-account.html');
  });
});

describe('readLang / device language (storage + navigator)', () => {
  let navLangs;
  beforeEach(() => {
    vi.stubGlobal('localStorage', memoryStorage());
    navLangs = ['en-US'];
    vi.stubGlobal('navigator', { get languages() { return navLangs; }, get language() { return navLangs[0]; } });
  });
  afterEach(() => vi.unstubAllGlobals());

  it('uses navigator languages on the web, the saved choice first', () => {
    expect(readLang()).toBe('en');
    navLangs = ['he-IL', 'en'];
    expect(readLang()).toBe('he');
    localStorage.setItem(LANG_KEY, 'en');
    expect(readLang()).toBe('en');
  });

  it('native device language is cached and applied (reload) only without a saved choice', async () => {
    const root = { attrs: {}, setAttribute(k, v) { this.attrs[k] = v; } };
    vi.stubGlobal('document', { documentElement: root });
    const reload = vi.fn();
    expect(await syncDeviceLang(async () => 'iw', { reload })).toBe('he');
    expect(localStorage.getItem(DEVICE_LANG_KEY)).toBe('he');
    expect(reload).toHaveBeenCalledTimes(1);
    expect(root.attrs).toMatchObject({ lang: 'he', dir: 'rtl' });
    // Same again: nothing changes, no reload loop.
    await syncDeviceLang(async () => 'he-IL', { reload });
    expect(reload).toHaveBeenCalledTimes(1);
    // Saved choice wins over the device.
    localStorage.setItem(LANG_KEY, 'en');
    expect(await syncDeviceLang(async () => 'fr', { reload })).toBe('en');
    expect(await syncDeviceLang(async () => 'he', { reload })).toBe('en');
    expect(reload).toHaveBeenCalledTimes(1);
  });
});

// ---- every key used in html / js exists in both dictionaries ----
const ROOT = new URL('..', import.meta.url).pathname;
function files(dir, ext) {
  return readdirSync(join(ROOT, dir), { withFileTypes: true }).flatMap((d) => {
    if (d.isDirectory()) return [];
    return d.name.endsWith(ext) ? [join(dir, d.name)] : [];
  });
}
const HTML = [...files('.', '.html'), ...files('en', '.html')];
const JS = [...files('js', '.js'), ...files('js/native', '.js')].filter((f) => !/i18n(-\w+)?\.js$/.test(f));
const ATTR_RE = /data-i18n(?:-html|-placeholder|-aria|-title|-content)?="([^"$]+)"/g;
const T_RE = /\bt\(\s*'([a-zA-Z0-9_.-]+)'/g;

function usedKeys() {
  const keys = new Map();
  const add = (k, f) => { if (!keys.has(k)) keys.set(k, f); };
  for (const f of [...HTML, ...JS]) {
    const src = readFileSync(join(ROOT, f), 'utf8');
    for (const m of src.matchAll(ATTR_RE)) add(m[1], f);
    for (const m of src.matchAll(T_RE)) add(m[1], f);
  }
  return keys;
}

describe('i18n dictionaries', () => {
  it('every data-i18n / t() key used in html and js exists in he and en', () => {
    const missing = [];
    for (const [key, file] of usedKeys()) {
      for (const lang of ['he', 'en']) {
        if (typeof STRINGS[lang][key] !== 'string') missing.push(`${lang}:${key} (${file})`);
      }
    }
    expect(missing).toEqual([]);
  });

  it('he and en have the same keys', () => {
    const he = Object.keys(STRINGS.he).filter((k) => !(k in STRINGS.en));
    const en = Object.keys(STRINGS.en).filter((k) => !(k in STRINGS.he));
    expect({ onlyHe: he, onlyEn: en }).toEqual({ onlyHe: [], onlyEn: [] });
  });

  it('English strings contain no Hebrew', () => {
    const bad = Object.entries(STRINGS.en).filter(([, v]) => /[֐-׿]/.test(v)).map(([k]) => k);
    expect(bad).toEqual([]);
  });

  it('every page sets <html lang> and dir from the resolved language before first paint', () => {
    for (const f of HTML) {
      const src = readFileSync(join(ROOT, f), 'utf8');
      expect(src, f).toContain("localStorage.getItem('senders-lang')");
      expect(src, f).toContain("localStorage.getItem('senders-device-lang')");
      expect(src, f).toMatch(/root\.setAttribute\('dir', lang === 'en' \? 'ltr' : 'rtl'\)/);
    }
  });
});
