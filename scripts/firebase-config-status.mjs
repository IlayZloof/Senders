#!/usr/bin/env node
/**
 * Is config/<env>.env's public Firebase web config complete? Used by the release / deploy workflows
 * to skip (with a warning, never a failure) builds of an environment whose Firebase project does not
 * exist yet: dev never falls back to prod.
 *
 *   node scripts/firebase-config-status.mjs dev   ->  firebase_ok=false
 *                                                     project_id=
 *                                                     missing=VITE_FIREBASE_API_KEY VITE_FIREBASE_...
 * Output is GITHUB_OUTPUT-ready key=value lines. Values printed are public (project id only).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const FIREBASE_KEYS = [
  'VITE_FIREBASE_API_KEY',
  'VITE_FIREBASE_AUTH_DOMAIN',
  'VITE_FIREBASE_PROJECT_ID',
  'VITE_FIREBASE_STORAGE_BUCKET',
  'VITE_FIREBASE_MESSAGING_SENDER_ID',
  'VITE_FIREBASE_APP_ID',
];

export function parseEnvFile(text) {
  const out = {};
  for (const line of String(text).split('\n')) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (m && !line.trim().startsWith('#')) out[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
  }
  return out;
}

export function firebaseConfigStatus(values) {
  const missing = FIREBASE_KEYS.filter((k) => {
    const v = String(values[k] || '').trim();
    return !v || /^__[A-Z0-9_]+__$/.test(v);
  });
  return { ok: missing.length === 0, projectId: missing.includes('VITE_FIREBASE_PROJECT_ID') ? '' : values.VITE_FIREBASE_PROJECT_ID, missing };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const envName = process.argv[2];
  if (!['dev', 'prod'].includes(envName)) {
    console.error('usage: node scripts/firebase-config-status.mjs dev|prod');
    process.exit(2);
  }
  const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
  const status = firebaseConfigStatus(parseEnvFile(fs.readFileSync(path.join(root, 'config', `${envName}.env`), 'utf8')));
  console.log(`firebase_ok=${status.ok}`);
  console.log(`project_id=${status.projectId || ''}`);
  console.log(`missing=${status.missing.join(' ')}`);
}
