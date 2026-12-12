#!/usr/bin/env node
/**
 * After an environment build, prove dist/ is safe to ship and wired to this environment only.
 *
 *   node scripts/check-env-bundle.mjs dev|prod [--allow-placeholders] [distDir]
 *   npm run check-env-bundle -- dev --allow-placeholders      (local / dev builds)
 *
 * Fails when:
 *  - a server-side secret is in the bundle: a Supabase service_role JWT, an sb_secret_ key, the word
 *    service_role as a string, a PEM private key, a Google service-account JSON, an FCM server key;
 *  - (release builds, i.e. without --allow-placeholders) a __MISSING_..__ placeholder from
 *    config/<env>.env is in the bundle;
 *  - the other environment's Supabase URL / anon key / Google client ids are in the bundle
 *    (skipped while both environments still share a value or it is a placeholder);
 *  - this environment's Supabase URL is not in the bundle (release builds).
 * Warns (never fails) on the __SUPPORT_EMAIL__ placeholder.
 * "This environment's" values = real environment variables (CI secrets) over config/<env>.env, the
 * same priority vite.config.js uses.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ENVS = { dev: 'config/dev.env', prod: 'config/prod.env' };
const root = resolve(import.meta.dirname, '..');

export function readEnvText(text) {
  const out = {};
  for (const line of String(text).split('\n')) {
    const m = /^([A-Z_][A-Z0-9_]*)=(.*)$/.exec(line.trim());
    if (m) out[m[1]] = m[2].trim();
  }
  return out;
}

const isPlaceholder = (v) => /^__[A-Z0-9_]+__$/.test(String(v || '').trim());
const escapeRe = (v) => v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function decodeJwtPayload(token) {
  try {
    const part = token.split('.')[1];
    const json = Buffer.from(part.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
    return JSON.parse(json);
  } catch {
    return null;
  }
}

/** Secret-looking content, whatever environment it belongs to. Returns problem strings. */
export function findSecrets(text) {
  const problems = [];
  for (const m of text.matchAll(/eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g)) {
    const payload = decodeJwtPayload(m[0]);
    if (payload?.role === 'service_role') problems.push('a Supabase service_role JWT is in the bundle');
  }
  if (/["'`]service_role["'`]/.test(text)) problems.push('the string "service_role" is in the bundle');
  if (/sb_secret_[A-Za-z0-9_-]{10,}/.test(text)) problems.push('a Supabase secret key (sb_secret_...) is in the bundle');
  if (/-----BEGIN (RSA |EC )?PRIVATE KEY-----/.test(text)) problems.push('a PEM private key is in the bundle');
  if (/"type"\s*:\s*"service_account"/.test(text)) problems.push('a Google service-account JSON is in the bundle');
  if (/AAAA[A-Za-z0-9_-]{7}:APA91b[A-Za-z0-9_-]{100,}/.test(text)) problems.push('an FCM legacy server key is in the bundle');
  return [...new Set(problems)];
}

export function findPlaceholders(text) {
  return [...new Set([...text.matchAll(/__MISSING_[A-Z0-9_]+__/g)].map((m) => m[0]))].sort();
}

function filesUnder(dir) {
  return readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry);
    return statSync(path).isDirectory() ? filesUnder(path) : [path];
  });
}

export function check({ name, distDir, allowPlaceholders, env = process.env }) {
  const other = name === 'dev' ? 'prod' : 'dev';
  const config = readEnvText(readFileSync(join(root, ENVS[name]), 'utf8'));
  const theirs = readEnvText(readFileSync(join(root, ENVS[other]), 'utf8'));
  const effective = (key) => (env[key] ? String(env[key]) : config[key] || '');

  if (!existsSync(join(distDir, 'index.html'))) throw new Error(`${distDir}/index.html missing: build first`);
  const bundle = filesUnder(distDir)
    .filter((f) => /\.(m?js|css|html|json|webmanifest)$/.test(f) && !f.endsWith('.map'))
    .map((f) => readFileSync(f, 'utf8'))
    .join('\n');

  const problems = [...findSecrets(bundle)];
  const warnings = [];

  const placeholders = findPlaceholders(bundle);
  if (placeholders.length) {
    const msg = `placeholders in the bundle: ${placeholders.join(', ')}`;
    if (allowPlaceholders) warnings.push(msg);
    else problems.push(`${msg} (release build; set the real values in config/${name}.env or as env vars)`);
  }
  if (bundle.includes('__SUPPORT_EMAIL__')) warnings.push('__SUPPORT_EMAIL__ placeholder is in the bundle (legal/support pages)');

  const ownUrl = effective('VITE_SUPABASE_URL');
  if (ownUrl && !isPlaceholder(ownUrl) && !bundle.includes(ownUrl)) {
    problems.push(`own Supabase URL (${ownUrl}) not found in the bundle`);
  }

  const crossKeys = [
    ['Supabase URL', 'VITE_SUPABASE_URL'],
    ['Supabase anon key', 'VITE_SUPABASE_ANON_KEY'],
    ['Google web client id', 'VITE_GOOGLE_WEB_CLIENT_ID'],
    ['Google iOS client id', 'VITE_GOOGLE_IOS_CLIENT_ID'],
    ['app origin', 'VITE_APP_ORIGIN'],
  ];
  for (const [label, key] of crossKeys) {
    const value = theirs[key];
    if (!value || isPlaceholder(value) || value === effective(key)) continue;
    // The other origin may legitimately be a prefix (https://senders... vs https://dev.senders...).
    const re = key === 'VITE_APP_ORIGIN' ? new RegExp(`["'\`]${escapeRe(value)}["'\`/]`) : new RegExp(escapeRe(value));
    if (re.test(bundle)) problems.push(`${other} ${label} is in the ${name} bundle`);
  }
  return { problems, warnings };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const name = args.find((a) => ENVS[a]);
  const allowPlaceholders = args.includes('--allow-placeholders');
  const distArg = args.find((a) => !ENVS[a] && !a.startsWith('--'));
  if (!name) {
    console.error('usage: node scripts/check-env-bundle.mjs dev|prod [--allow-placeholders] [distDir]');
    process.exit(2);
  }
  const { problems, warnings } = check({ name, distDir: resolve(distArg ?? join(root, 'dist')), allowPlaceholders });
  for (const w of warnings) console.warn(`warning: ${w}`);
  if (problems.length) {
    console.error(`bundle check (${name}) FAILED:\n - ${problems.join('\n - ')}`);
    process.exit(1);
  }
  console.log(`bundle check (${name}${allowPlaceholders ? ', placeholders allowed' : ''}) ok: no secrets, nothing from the other environment`);
}
