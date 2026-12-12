#!/usr/bin/env node
// Idempotent owner approval in one Firebase project (workflow .github/workflows/approve-owners.yml,
// docs/native-apps.md "Owners and admins").
// Email lists come from files (one email per line, '#' starts a comment, blank lines ignored):
//   ops/approve-emails.txt  -> profiles/{uid}.status = 'active'
//   ops/admin-emails.txt    -> also profiles/{uid}.is_admin = true and
//                              profiles/{uid}/private/authority.role = 'superadmin' (implies approve)
// Looks users up by email in Firebase Auth and sets ONLY those fields on EXISTING docs: never creates a
// document, never deletes, touches no user outside the lists. Logs uids + status/role changes only
// (no emails; a user that is not found is logged by its line number in the file).
// Usage: SA_JSON=... node scripts/approve-owners.mjs --project <dev|prod> [--dry-run]
import { readFileSync } from 'node:fs';
import { createSign } from 'node:crypto';
import { pathToFileURL } from 'node:url';

export const APPROVE_FILE = 'ops/approve-emails.txt';
export const ADMIN_FILE = 'ops/admin-emails.txt';
const EMAIL_RE = /^[^\s@#]+@[^\s@#]+\.[^\s@#]+$/;

/** Parse an email list file: one per line, '#' comments, blank lines skipped, lower-cased, de-duplicated. */
export function parseEmailList(text, label = 'list') {
  const out = [];
  String(text || '').split(/\r?\n/).forEach((raw, i) => {
    const line = raw.replace(/#.*$/, '').trim().toLowerCase();
    if (!line) return;
    if (!EMAIL_RE.test(line)) throw new Error(`${label}: line ${i + 1} is not a single email address`);
    if (!out.includes(line)) out.push(line);
  });
  return out;
}

/** Entries to process: every approve email, plus admin emails (admins are approved too). */
export function ownerEntries(approve, admins) {
  const all = [...approve, ...admins.filter((e) => !approve.includes(e))];
  return all.map((email, i) => ({ email, n: i + 1, admin: admins.includes(email) }));
}

async function main() {
  const args = process.argv.slice(2);
  const alias = args[args.indexOf('--project') + 1];
  const dryRun = args.includes('--dry-run');
  const entries = ownerEntries(
    parseEmailList(readFileSync(APPROVE_FILE, 'utf8'), APPROVE_FILE),
    parseEmailList(readFileSync(ADMIN_FILE, 'utf8'), ADMIN_FILE),
  );
  const project = (JSON.parse(readFileSync('.firebaserc', 'utf8')).projects || {})[alias] || alias;
  const sa = JSON.parse(process.env.SA_JSON || '{}');
  if (!sa.client_email) { console.error('SA_JSON not set'); process.exit(2); }
  if (sa.project_id && sa.project_id !== project) { console.error('service account is for another project; refusing'); process.exit(2); }

  const b64u = (s) => Buffer.from(s).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const head = b64u(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claim = b64u(JSON.stringify({ iss: sa.client_email, scope: 'https://www.googleapis.com/auth/cloud-platform', aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600 }));
  const sig = createSign('RSA-SHA256').update(head + '.' + claim).sign(sa.private_key, 'base64url');
  const tr = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: head + '.' + claim + '.' + sig }) });
  if (!tr.ok) throw new Error('token: HTTP ' + tr.status);
  const token = (await tr.json()).access_token;

  async function api(method, url, body) {
    const r = await fetch(url, { method, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    const j = await r.json().catch(() => ({}));
    return { ok: r.ok, status: r.status, j };
  }
  const DOCS = 'https://firestore.googleapis.com/v1/projects/' + project + '/databases/(default)/documents';
  const exists = '&currentDocument.exists=true'; // PATCH fails instead of creating a document
  console.log('project ' + project + (dryRun ? ' (dry run)' : '') + ', ' + entries.length + ' listed user(s)');
  let failed = false;

  for (const { email, n, admin } of entries) {
    const tag = 'entry #' + n;
    const look = await api('POST', 'https://identitytoolkit.googleapis.com/v1/projects/' + project + '/accounts:lookup', { email: [email] });
    if (!look.ok) { console.log(tag + ': auth lookup failed HTTP ' + look.status); failed = true; continue; }
    const user = (look.j.users || [])[0];
    if (!user) { console.log(tag + ': no Firebase Auth user (skipped)'); continue; }
    const uid = user.localId;
    const prof = await api('GET', DOCS + '/profiles/' + uid);
    if (prof.status === 404) { console.log('uid ' + uid + ': no profiles doc (skipped, nothing created)'); continue; }
    if (!prof.ok) { console.log('uid ' + uid + ': profile read failed HTTP ' + prof.status); failed = true; continue; }
    const f = prof.j.fields || {};
    const oldStatus = f.status?.stringValue ?? '(none)';
    const fields = { status: { stringValue: 'active' } };
    const mask = ['status'];
    if (admin) { fields.is_admin = { booleanValue: true }; mask.push('is_admin'); }
    const same = oldStatus === 'active' && (!admin || f.is_admin?.booleanValue === true);
    if (!same && !dryRun) {
      const q = mask.map((m) => 'updateMask.fieldPaths=' + m).join('&');
      const up = await api('PATCH', DOCS + '/profiles/' + uid + '?' + q + exists, { fields });
      if (!up.ok) { console.log('uid ' + uid + ': profile update failed HTTP ' + up.status); failed = true; continue; }
    }
    console.log('uid ' + uid + ': status ' + oldStatus + ' -> active' + (same ? ' (unchanged)' : '') + (admin ? ', is_admin true' : ''));
    if (!admin) continue;
    const au = await api('GET', DOCS + '/profiles/' + uid + '/private/authority');
    if (au.status === 404) { console.log('uid ' + uid + ': no private/authority doc (role skipped, nothing created; the Worker bootstrap creates it for OWNER_EMAILS)'); continue; }
    if (!au.ok) { console.log('uid ' + uid + ': authority read failed HTTP ' + au.status); failed = true; continue; }
    const oldRole = au.j.fields?.role?.stringValue ?? '(none)';
    if (oldRole !== 'superadmin' && !dryRun) {
      const up = await api('PATCH', DOCS + '/profiles/' + uid + '/private/authority?updateMask.fieldPaths=role' + exists, { fields: { role: { stringValue: 'superadmin' } } });
      if (!up.ok) { console.log('uid ' + uid + ': authority update failed HTTP ' + up.status); failed = true; continue; }
    }
    console.log('uid ' + uid + ': role ' + oldRole + ' -> superadmin' + (oldRole === 'superadmin' ? ' (unchanged)' : ''));
  }
  process.exit(failed ? 1 : 0);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => { console.error(String(e?.message || e)); process.exit(1); });
}
