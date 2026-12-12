import { describe, expect, it } from 'vitest';
import { excluded, resized } from '../scripts/prepare-native-web.mjs';
import { versionCode, FLOOR } from '../scripts/android-version.mjs';
import { reversedClientId, envXcconfig, PLACEHOLDER_SCHEME } from '../scripts/ios-env-xcconfig.mjs';
import { check, findSecrets, findServerSecretNames, findPlaceholders, readEnvText } from '../scripts/check-env-bundle.mjs';
import { firebaseConfigStatus, parseEnvFile as parseConfigFile } from '../scripts/firebase-config-status.mjs';
import { configEnvName, parseEnvFile } from '../vite.config.js';

const b64url = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');
const fakeJwt = (payload) => `${b64url({ alg: 'HS256', typ: 'JWT' })}.${b64url(payload)}.c2lnbmF0dXJlc2lnbmF0dXJl`;

describe('prepare-native-web', () => {
  it('leaves web-only files out of the app', () => {
    expect(excluded('sw.js')).toBe(true);
    expect(excluded('manifest.webmanifest')).toBe(true);
    expect(excluded('_headers')).toBe(true);
    expect(excluded('assets/ui-abc.js.map')).toBe(true);
    expect(excluded('assets/ui-abc.js')).toBe(false);
    expect(excluded('privacy.html')).toBe(false);
    expect(excluded('images/spots/a.jpg')).toBe(false);
  });
  it('downscales spot and hero photos only', () => {
    expect(resized('images/spots/akko.jpg')).toBe(true);
    expect(resized('images/hero/hero.png')).toBe(true);
    expect(resized('icons/icon-512.png')).toBe(false);
    expect(resized('images/spots/readme.txt')).toBe(false);
  });
});

describe('android-version', () => {
  it('never goes below the floor and grows with the run', () => {
    expect(versionCode(1, 1)).toBeGreaterThanOrEqual(FLOOR);
    expect(versionCode(100, 2)).toBe(2002);
    expect(versionCode(100, 3)).toBeGreaterThan(versionCode(100, 2));
  });
  it('rejects bad input', () => {
    expect(() => versionCode('x', 1)).toThrow();
    expect(() => versionCode(1, 10)).toThrow();
  });
});

describe('ios-env-xcconfig', () => {
  it('reverses a Google iOS client id', () => {
    expect(reversedClientId('123-abc.apps.googleusercontent.com')).toBe('com.googleusercontent.apps.123-abc');
  });
  it('uses a placeholder scheme for placeholders / empty values', () => {
    expect(reversedClientId('__MISSING_GOOGLE_IOS_CLIENT_ID__')).toBe('');
    const text = envXcconfig('dev', 'PRODUCT_BUNDLE_IDENTIFIER = co.aviz.senders.dev', { VITE_GOOGLE_IOS_CLIENT_ID: '' });
    expect(text).toContain(`GOOGLE_REVERSED_CLIENT_ID = ${PLACEHOLDER_SCHEME}`);
    expect(text).toContain('co.aviz.senders.dev');
  });
});

describe('check-env-bundle', () => {
  it('flags a service_role JWT but not an anon JWT', () => {
    expect(findSecrets(`const k="${fakeJwt({ role: 'service_role', iss: 'supabase' })}"`)).toHaveLength(1);
    expect(findSecrets(`const k="${fakeJwt({ role: 'anon', iss: 'supabase' })}"`)).toHaveLength(0);
  });
  it('flags other secret shapes', () => {
    expect(findSecrets('x="sb_secret_abcdefghijklmnop"').length).toBe(1);
    expect(findSecrets('-----BEGIN PRIVATE KEY-----').length).toBe(1);
    expect(findSecrets('{"type": "service_account"}').length).toBe(1);
    expect(findSecrets('role:"service_role"').length).toBe(1);
  });
  it('flags Firebase service accounts, APNs keys and R2 credentials', () => {
    expect(findSecrets('{"private_key": "MIIEvQIBADANBgkqhkiG9w0BAQEFAASC"}')).toHaveLength(1);
    expect(findSecrets('-----BEGIN EC PRIVATE KEY-----')).toHaveLength(1);
    expect(findServerSecretNames('env.R2_SECRET_ACCESS_KEY')).toHaveLength(1);
    expect(findServerSecretNames('x=env.FIREBASE_SERVICE_ACCOUNT_JSON')).toHaveLength(1);
    expect(findSecrets('{secretAccessKey:"abcdefghijklmnopqrstuvwxyz0123"}')).toHaveLength(1);
    // Public Firebase web config is fine.
    expect(findSecrets('{apiKey:"AIzaSyA-public-web-key",projectId:"senders-aviz",appId:"1:249607581768:web:x"}')).toEqual([]);
  });
  it('lists __MISSING_ placeholders once each', () => {
    expect(findPlaceholders('a __MISSING_X__ b __MISSING_X__ __MISSING_Y_2__ __SUPPORT_EMAIL__')).toEqual(['__MISSING_X__', '__MISSING_Y_2__']);
  });
  it('parses env files', () => {
    expect(readEnvText('# c\nVITE_A=1\n  VITE_B = x\nVITE_C=a=b\n')).toEqual({ VITE_A: '1', VITE_C: 'a=b' });
  });
});

describe('vite env config', () => {
  it('maps Vite modes to config files', () => {
    expect(configEnvName('development')).toBe('dev');
    expect(configEnvName('dev')).toBe('dev');
    expect(configEnvName('production')).toBe('prod');
    expect(configEnvName('prod')).toBe('prod');
  });
  it('the committed config files have the expected keys and no secrets', async () => {
    const { readFileSync } = await import('node:fs');
    for (const name of ['dev', 'prod']) {
      const text = readFileSync(new URL(`../config/${name}.env`, import.meta.url), 'utf8');
      const env = parseEnvFile(text);
      expect(env.VITE_ENV).toBe(name);
      const firebaseKeys = ['API_KEY', 'AUTH_DOMAIN', 'PROJECT_ID', 'STORAGE_BUCKET', 'MESSAGING_SENDER_ID', 'APP_ID'].map((k) => `VITE_FIREBASE_${k}`);
      for (const key of ['VITE_APP_ORIGIN', 'VITE_PUSH_ENABLED', ...firebaseKeys]) {
        expect(env[key], `${name} ${key}`).toBeTruthy();
      }
      expect(Object.keys(env).filter((k) => /SUPABASE/.test(k))).toEqual([]);
      expect(findSecrets(text)).toEqual([]);
    }
    // Prod = senders-aviz, dev = senders-aviz-dev; dev must never point at the prod project.
    const prod = parseEnvFile(readFileSync(new URL('../config/prod.env', import.meta.url), 'utf8'));
    const dev = parseEnvFile(readFileSync(new URL('../config/dev.env', import.meta.url), 'utf8'));
    expect(prod.VITE_FIREBASE_PROJECT_ID).toBe('senders-aviz');
    expect(prod.VITE_FIREBASE_MESSAGING_SENDER_ID).toBe('249607581768');
    expect(dev.VITE_FIREBASE_PROJECT_ID).toBe('senders-aviz-dev');
    expect(dev.VITE_FIREBASE_MESSAGING_SENDER_ID).toBe('1080770441179');
    for (const env of [prod, dev]) {
      const sender = env.VITE_FIREBASE_MESSAGING_SENDER_ID;
      expect(env.VITE_FIREBASE_APP_ID.startsWith(`1:${sender}:web:`)).toBe(true);
      expect(env.VITE_GOOGLE_WEB_CLIENT_ID.startsWith(`${sender}-`)).toBe(true);
      expect(env.VITE_GOOGLE_IOS_CLIENT_ID.startsWith(`${sender}-`)).toBe(true);
    }
    for (const key of Object.keys(prod).filter((k) => k.startsWith('VITE_FIREBASE_') || k.startsWith('VITE_GOOGLE_'))) {
      expect(dev[key], key).not.toBe(prod[key]);
    }
  });
});

describe('check-env-bundle cross-environment ids', () => {
  it('prod senders-aviz is not found inside dev senders-aviz-dev, but a real prod id is', async () => {
    const { mkdtempSync, writeFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const bundle = (js) => {
      const dir = mkdtempSync(join(tmpdir(), 'senders-bundle-'));
      writeFileSync(join(dir, 'index.html'), '<!doctype html>');
      writeFileSync(join(dir, 'app.js'), js);
      return dir;
    };
    const dev = 'const c={projectId:"senders-aviz-dev",authDomain:"senders-aviz-dev.firebaseapp.com"};';
    expect(check({ name: 'dev', distDir: bundle(dev), allowPlaceholders: false, env: {} }).problems).toEqual([]);
    const leaked = check({ name: 'dev', distDir: bundle(`${dev}const p="senders-aviz";`), allowPlaceholders: false, env: {} });
    expect(leaked.problems).toContain('prod Firebase project id is in the dev bundle');
  });
});

describe('firebase-config-status', () => {
  it('prod and dev are complete, each on its own project', async () => {
    const { readFileSync } = await import('node:fs');
    const prod = firebaseConfigStatus(parseConfigFile(readFileSync('config/prod.env', 'utf8')));
    expect(prod).toEqual({ ok: true, projectId: 'senders-aviz', missing: [] });
    const dev = firebaseConfigStatus(parseConfigFile(readFileSync('config/dev.env', 'utf8')));
    expect(dev).toEqual({ ok: true, projectId: 'senders-aviz-dev', missing: [] });
  });

  it('placeholders count as missing (an unconfigured environment is skipped, no prod fallback)', () => {
    const dev = firebaseConfigStatus({ VITE_FIREBASE_PROJECT_ID: '__MISSING_DEV_FIREBASE_PROJECT_ID__' });
    expect(dev.ok).toBe(false);
    expect(dev.projectId).toBe('');
    expect(dev.missing).toContain('VITE_FIREBASE_PROJECT_ID');
  });

  it('.firebaserc and wrangler.jsonc use the same project per environment as config/*.env', async () => {
    const { readFileSync } = await import('node:fs');
    const rc = JSON.parse(readFileSync('.firebaserc', 'utf8')).projects;
    expect(rc).toMatchObject({ prod: 'senders-aviz', dev: 'senders-aviz-dev' });
    const wrangler = readFileSync('wrangler.jsonc', 'utf8');
    expect(wrangler).toMatch(/"FIREBASE_PROJECT_ID": "senders-aviz",/);
    expect(wrangler).toMatch(/"FIREBASE_PROJECT_ID": "senders-aviz-dev",/);
  });
});
