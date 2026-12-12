#!/usr/bin/env node
/**
 * One-time Supabase -> Firebase (Firestore + Auth import file) + Cloudflare R2 migration.
 * Read migration/README.md first (order, credentials, cutover, verification, rollback).
 *
 *   node migration/migrate.mjs --project senders-aviz --media-base https://<host>/media --dry-run
 *   node migration/migrate.mjs --project senders-aviz --media-base https://<host>/media
 *
 * Flags
 *   --project <id>       required; must equal the service account's project_id (no accidental prod)
 *   --media-base <url>   public base of the Worker's /media route (MEDIA_PUBLIC_BASE or https://<site>/media)
 *   --dry-run            read everything, write nothing (no Firestore, no R2, no users.json); print counts
 *   --skip-media         do not copy files to R2 (URLs are still rewritten to R2 keys)
 *   --only a,b           only these Supabase tables (e.g. --only jump_videos,jump_video_likes)
 *   --auth-json <file>   auth.users export (JSON array, with an "identities" array per user) when
 *                        SUPABASE_DB_URL is not given; see README "Auth export"
 *   --out <dir>          output dir for users.json + report.json (default migration/out, git-ignored)
 *
 * Environment (never printed, never written to disk by this script)
 *   Source, one of:
 *     SUPABASE_DB_URL                          Postgres connection string (needs `npm i --no-save pg`);
 *                                              also reads auth.users / auth.identities (bcrypt hashes)
 *     SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY PostgREST + Storage with the service role key
 *                                              (auth hashes then come from --auth-json)
 *   Firestore: FIREBASE_SERVICE_ACCOUNT_FILE   path to the service-account JSON of --project
 *   R2 (S3 API): R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET
 *
 * Idempotent: every Firestore document id is derived from the Supabase row (overwrite on re-run),
 * R2 objects are skipped when an object with the same size already exists, avatar keys are content
 * hashes. Safe to re-run after a partial failure.
 */
import { createHash, createHmac } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { commitWrites, parseServiceAccount } from '../server/firestore.js';
import {
  TABLES, authUserRecord, avatarKeyFor, groupIdentities, mediaUrlFor, parseImageDataUrl, rowToDoc,
  splitProfile, storagePathFromUrl, videoKeyFor,
} from './transform.mjs';

// ---------- args ----------
const argv = process.argv.slice(2);
const flag = (name) => argv.includes(`--${name}`);
const opt = (name, fallback = '') => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : fallback;
};
const DRY = flag('dry-run');
const SKIP_MEDIA = flag('skip-media');
const PROJECT = opt('project');
const MEDIA_BASE = opt('media-base');
const ONLY = new Set(opt('only').split(',').map((s) => s.trim()).filter(Boolean));
const OUT = opt('out', path.join(path.dirname(new URL(import.meta.url).pathname), 'out'));
const OWNER_EMAILS = String(process.env.OWNER_EMAILS || 'ilay.zloof@gmail.com').toLowerCase().split(',').map((s) => s.trim()).filter(Boolean);

function die(msg) {
  console.error(`migrate: ${msg}`);
  process.exit(1);
}

if (!PROJECT || PROJECT.startsWith('__MISSING_')) die('--project <firebase project id> is required');
if (!MEDIA_BASE || !/^https:\/\//.test(MEDIA_BASE)) die('--media-base https://<host>/media is required');

const env = process.env;
const counts = {};
const count = (key, n = 1) => {
  counts[key] = (counts[key] || 0) + n;
};
const log = (...a) => console.log(DRY ? '[dry-run]' : '[migrate]', ...a);

// ---------- source: Postgres or PostgREST ----------
let pg = null;
async function source() {
  if (env.SUPABASE_DB_URL) {
    let Client;
    try {
      ({ Client } = (await import('pg')).default);
    } catch {
      die('SUPABASE_DB_URL is set but the pg package is missing: npm i --no-save pg');
    }
    pg = new Client({ connectionString: env.SUPABASE_DB_URL, ssl: { rejectUnauthorized: false } });
    await pg.connect();
    return 'postgres';
  }
  if (env.SUPABASE_URL && env.SUPABASE_SERVICE_ROLE_KEY) return 'rest';
  die('set SUPABASE_DB_URL, or SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY');
  return '';
}

async function readTable(mode, table) {
  if (mode === 'postgres') {
    const { rows } = await pg.query(`select * from public.${table}`);
    return rows.map((r) => JSON.parse(JSON.stringify(r)));
  }
  const rows = [];
  const pageSize = 1000;
  for (let offset = 0; ; offset += pageSize) {
    const res = await fetch(`${env.SUPABASE_URL}/rest/v1/${table}?select=*&limit=${pageSize}&offset=${offset}`, {
      headers: { apikey: env.SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}` },
    });
    if (res.status === 404) return null; // table never created in this project
    if (!res.ok) throw new Error(`read ${table}: ${res.status}`);
    const page = await res.json();
    rows.push(...page);
    if (page.length < pageSize) return rows;
  }
}

async function readAuth(mode) {
  if (mode === 'postgres') {
    const users = (await pg.query(
      'select id, email, encrypted_password, email_confirmed_at, confirmed_at, created_at, last_sign_in_at, banned_until, raw_user_meta_data from auth.users'
    )).rows;
    const identities = (await pg.query('select user_id, provider, provider_id, identity_data from auth.identities')).rows;
    return { users, identities };
  }
  const file = opt('auth-json');
  if (!file) return null;
  const users = JSON.parse(fs.readFileSync(file, 'utf8'));
  const identities = users.flatMap((u) => (u.identities || []).map((i) => ({ ...i, user_id: u.id })));
  return { users, identities };
}

async function downloadVideo(mode, storagePath) {
  const base = env.SUPABASE_URL || '';
  if (!base) throw new Error('SUPABASE_URL is needed to download videos');
  const headers = env.SUPABASE_SERVICE_ROLE_KEY
    ? { apikey: env.SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}` }
    : {};
  const url = `${base}/storage/v1/object/${headers.apikey ? '' : 'public/'}jump-videos/${storagePath.split('/').map(encodeURIComponent).join('/')}`;
  const res = await fetch(url, { headers });
  if (res.status === 404 || res.status === 400) return null;
  if (!res.ok) throw new Error(`download ${storagePath}: ${res.status}`);
  return { bytes: Buffer.from(await res.arrayBuffer()), type: res.headers.get('content-type') || 'video/mp4' };
}

// ---------- R2 over the S3 API (SigV4, UNSIGNED-PAYLOAD) ----------
const sha256hex = (s) => createHash('sha256').update(s).digest('hex');
const hmac = (k, s) => createHmac('sha256', k).update(s).digest();

function r2Request(method, key, { body, contentType } = {}) {
  const host = `${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`;
  const pathName = `/${env.R2_BUCKET}/${key.split('/').map(encodeURIComponent).join('/')}`;
  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const day = amzDate.slice(0, 8);
  const headers = { host, 'x-amz-content-sha256': 'UNSIGNED-PAYLOAD', 'x-amz-date': amzDate };
  if (contentType) headers['content-type'] = contentType;
  const names = Object.keys(headers).sort();
  const canonical = [method, pathName, '', names.map((n) => `${n}:${headers[n]}\n`).join(''), names.join(';'), 'UNSIGNED-PAYLOAD'].join('\n');
  const scope = `${day}/auto/s3/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256hex(canonical)].join('\n');
  const kSigning = hmac(hmac(hmac(hmac(`AWS4${env.R2_SECRET_ACCESS_KEY}`, day), 'auto'), 's3'), 'aws4_request');
  const signature = createHmac('sha256', kSigning).update(toSign).digest('hex');
  const { host: _h, ...sendHeaders } = headers;
  sendHeaders.Authorization = `AWS4-HMAC-SHA256 Credential=${env.R2_ACCESS_KEY_ID}/${scope}, SignedHeaders=${names.join(';')}, Signature=${signature}`;
  return fetch(`https://${host}${pathName}`, { method, headers: sendHeaders, body });
}

async function r2Put(key, bytes, contentType) {
  const head = await r2Request('HEAD', key);
  if (head.ok && Number(head.headers.get('content-length')) === bytes.length) return 'exists';
  const res = await r2Request('PUT', key, { body: bytes, contentType });
  if (!res.ok) throw new Error(`r2 put ${key}: ${res.status}`);
  return 'put';
}

function requireR2() {
  for (const k of ['R2_ACCOUNT_ID', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'R2_BUCKET']) {
    if (!env[k]) die(`${k} is required (or pass --skip-media)`);
  }
}

// ---------- media ----------
async function migrateAvatar(profile) {
  const parsed = parseImageDataUrl(profile.avatar_url);
  if (!parsed) return profile; // already a URL (Google photo) or empty
  const key = avatarKeyFor(profile.id, parsed.ext, sha256hex(parsed.bytes));
  count('avatars.found');
  if (!DRY && !SKIP_MEDIA) count(`avatars.${await r2Put(key, parsed.bytes, parsed.type)}`);
  return { ...profile, avatar_url: mediaUrlFor(MEDIA_BASE, key) };
}

async function migrateVideo(mode, row) {
  const storagePath = storagePathFromUrl(row.video_url);
  if (!storagePath) {
    count('videos.external_url_kept');
    return row;
  }
  const key = videoKeyFor(storagePath, row.user_id);
  if (!key) {
    count('videos.bad_path');
    console.warn(`video ${row.id}: unusable storage path, URL kept`);
    return row;
  }
  count('videos.found');
  if (!DRY && !SKIP_MEDIA) {
    const file = await downloadVideo(mode, storagePath);
    if (!file) {
      count('videos.missing_in_storage');
      console.warn(`video ${row.id}: file missing in Supabase Storage, URL rewritten anyway`);
    } else {
      count(`videos.${await r2Put(key, file.bytes, file.type)}`);
    }
  }
  return { ...row, video_url: mediaUrlFor(MEDIA_BASE, key) };
}

/** Commits of at most 400 writes and ~6 MB (Firestore: 500 writes / 10 MiB per request). */
function* commitChunks(writes, maxWrites = 400, maxBytes = 6_000_000) {
  let chunk = [];
  let bytes = 0;
  for (const w of writes) {
    const size = Buffer.byteLength(JSON.stringify(w.data)) + w.path.length + 200;
    if (chunk.length && (chunk.length >= maxWrites || bytes + size > maxBytes)) {
      yield chunk;
      chunk = [];
      bytes = 0;
    }
    chunk.push({ path: w.path, data: w.data });
    bytes += size;
  }
  if (chunk.length) yield chunk;
}

// ---------- main ----------
async function main() {
  const saFile = env.FIREBASE_SERVICE_ACCOUNT_FILE;
  if (!saFile) die('FIREBASE_SERVICE_ACCOUNT_FILE is required (path to the service-account JSON)');
  const sa = parseServiceAccount(fs.readFileSync(saFile, 'utf8'));
  if (!sa) die('FIREBASE_SERVICE_ACCOUNT_FILE is not a service-account JSON');
  if (sa.project_id !== PROJECT) die(`service account is for ${sa.project_id}, not --project ${PROJECT}`);
  if (!DRY && !SKIP_MEDIA) requireR2();

  const mode = await source();
  log(`source=${mode} project=${PROJECT} media=${MEDIA_BASE}${SKIP_MEDIA ? ' (skip media)' : ''}`);

  const writes = [];
  const want = (t) => !ONLY.size || ONLY.has(t);

  for (const spec of TABLES) {
    if (!want(spec.table)) continue;
    const rows = await readTable(mode, spec.table);
    if (rows === null) {
      count(`${spec.table}.absent`);
      continue;
    }
    count(`${spec.table}.read`, rows.length);
    for (const row of rows) {
      try {
        if (spec.table === 'profiles') {
          const { profile, account, authority } = splitProfile(row, { ownerEmails: OWNER_EMAILS });
          const withAvatar = await migrateAvatar(profile);
          writes.push({ path: `profiles/${profile.id}`, data: withAvatar });
          if (account.email) writes.push({ path: `accounts/${profile.id}`, data: account });
          if (authority) writes.push({ path: `profiles/${profile.id}/private/authority`, data: authority });
          count('profiles.written');
          if (authority) count('authority.written');
          continue;
        }
        if (spec.table === 'push_tokens') {
          writes.push({
            path: `push_tokens/${sha256hex(String(row.token))}`,
            data: rowToDoc({ ...spec, id: () => 'x' }, row).data,
          });
          delete writes.at(-1).data.id;
          count('push_tokens.written');
          continue;
        }
        let doc = rowToDoc(spec, row);
        if (spec.table === 'jump_videos') doc = { ...doc, data: await migrateVideo(mode, doc.data) };
        if (spec.table === 'spot_posts' && String(doc.data.photo || '').length > 700000) {
          count('spot_posts.photo_over_700k');
          console.warn(`spot_post ${doc.data.id}: photo over the 700 KB rules cap (kept; editing it later fails)`);
        }
        writes.push(doc);
        count(`${spec.table}.written`);
      } catch (err) {
        count(`${spec.table}.failed`);
        console.warn(`${spec.table} row skipped: ${err.message}`);
      }
    }
  }

  // Auth: users.json for `firebase auth:import --hash-algo=BCRYPT --rounds=10`
  let users = null;
  if (!ONLY.size || ONLY.has('auth')) {
    const auth = await readAuth(mode);
    if (!auth) {
      count('auth.skipped_no_source');
      console.warn('auth: no SUPABASE_DB_URL and no --auth-json; users.json not produced');
    } else {
      const byUser = groupIdentities(auth.identities);
      users = auth.users.map((u) => authUserRecord(u, byUser.get(String(u.id)) || []));
      count('auth.users', users.length);
      count('auth.with_password', users.filter((u) => u.passwordHash).length);
      count('auth.with_google', users.filter((u) => u.providerUserInfo?.some((p) => p.providerId === 'google.com')).length);
      count('auth.with_apple', users.filter((u) => u.providerUserInfo?.some((p) => p.providerId === 'apple.com')).length);
    }
  }

  count('firestore.documents', writes.length);
  if (!DRY) {
    fs.mkdirSync(OUT, { recursive: true, mode: 0o700 });
    if (users) {
      // Contains bcrypt hashes: owner-only file, git-ignored (migration/out/). Delete after the import.
      fs.writeFileSync(path.join(OUT, 'users.json'), JSON.stringify({ users }, null, 1), { mode: 0o600 });
    }
    for (const chunk of commitChunks(writes)) {
      await commitWrites(sa, chunk);
      count('firestore.committed', chunk.length);
    }
    fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify({ at: new Date().toISOString(), project: PROJECT, counts }, null, 2));
  }

  if (pg) await pg.end();
  log('counts:');
  for (const [k, v] of Object.entries(counts).sort()) console.log(`  ${k.padEnd(36)} ${v}`);
  if (DRY) log('nothing was written. Re-run without --dry-run to migrate.');
}

main().catch(async (err) => {
  console.error(`migrate failed: ${err?.message || err}`);
  if (pg) await pg.end().catch(() => {});
  process.exit(1);
});
