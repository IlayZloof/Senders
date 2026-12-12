#!/usr/bin/env node
// One-off, idempotent: approve the owner accounts in one Firebase project.
// Looks users up by email in Firebase Auth, then sets ONLY these fields on their docs:
//   profiles/{uid}.status = 'active' (both users); profiles/{uid}.is_admin = true and
//   profiles/{uid}/private/authority.role = 'superadmin' (ADMINS only).
// Never creates a missing profile, never deletes, touches no other user. Logs uids + status changes only.
// Usage: SA_JSON=... node scripts/approve-owners.mjs --project <dev|prod> [--dry-run]
import { readFileSync } from 'node:fs';
import { createSign } from 'node:crypto';

const APPROVE = ['ilay.zloof@gmail.com', 'avizaviz@gmail.com'];
const ADMINS = ['ilay.zloof@gmail.com'];

const args = process.argv.slice(2);
const alias = args[args.indexOf('--project') + 1];
const dryRun = args.includes('--dry-run');
const project = (JSON.parse(readFileSync('.firebaserc', 'utf8')).projects || {})[alias] || alias;
const sa = JSON.parse(process.env.SA_JSON || '{}');
if (!sa.client_email) { console.error('SA_JSON not set'); process.exit(2); }
if (sa.project_id && sa.project_id !== project) { console.error('service account is for another project; refusing'); process.exit(2); }
const b64u = (s) => Buffer.from(s).toString('base64url');
async function accessToken() {
  const now = Math.floor(Date.now() / 1000);
  const head = b64u(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claim = b64u(JSON.stringify({ iss: sa.client_email, scope: 'https://www.googleapis.com/auth/cloud-platform', aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600 }));
  const sig = createSign('RSA-SHA256').update(head + '.' + claim).sign(sa.private_key, 'base64url');
  const r = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: head + '.' + claim + '.' + sig }) });
  const j = await r.json();
  if (!r.ok) throw new Error('token: HTTP ' + r.status);
  return j.access_token;
}
const token = await accessToken();
async function api(method, url, body) {
  const r = await fetch(url, { method, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json().catch(() => ({}));
  return { ok: r.ok, status: r.status, j };
}
const DOCS = 'https://firestore.googleapis.com/v1/projects/' + project + '/databases/(default)/documents';
console.log('project ' + project + (dryRun ? ' (dry run)' : ''));
let failed = false;
for (const email of APPROVE) {
  const look = await api('POST', 'https://identitytoolkit.googleapis.com/v1/projects/' + project + '/accounts:lookup', { email: [email] });
  if (!look.ok) { console.log(email + ': auth lookup failed HTTP ' + look.status + ' ' + (look.j?.error?.message || '')); failed = true; continue; }
  const user = (look.j.users || [])[0];
  if (!user) { console.log(email + ': no Firebase Auth user in ' + project + ' (skipped)'); continue; }
  const uid = user.localId;
  const prof = await api('GET', DOCS + '/profiles/' + uid);
  if (prof.status === 404) { console.log(email + ': uid ' + uid + ' has no profiles doc (skipped, nothing created)'); continue; }
  if (!prof.ok) { console.log(email + ': uid ' + uid + ' profile read failed HTTP ' + prof.status + ' ' + (prof.j?.error?.message || '')); failed = true; continue; }
  const f = prof.j.fields || {};
  const oldStatus = f.status?.stringValue ?? '(none)';
  const admin = ADMINS.includes(email);
  const fields = { status: { stringValue: 'active' } };
  const mask = ['status'];
  if (admin) { fields.is_admin = { booleanValue: true }; mask.push('is_admin'); }
  const same = oldStatus === 'active' && (!admin || f.is_admin?.booleanValue === true);
  if (!same && !dryRun) {
    const q = mask.map((m) => 'updateMask.fieldPaths=' + m).join('&');
    const up = await api('PATCH', DOCS + '/profiles/' + uid + '?' + q + '&currentDocument.exists=true', { fields });
    if (!up.ok) { console.log(email + ': uid ' + uid + ' profile update failed HTTP ' + up.status + ' ' + (up.j?.error?.message || '')); failed = true; continue; }
  }
  console.log(email + ': uid ' + uid + ' status ' + oldStatus + ' -> active' + (same ? ' (unchanged)' : '') + (admin ? ', is_admin true' : ''));
  if (admin) {
    const au = await api('GET', DOCS + '/profiles/' + uid + '/private/authority');
    const oldRole = au.ok ? (au.j.fields?.role?.stringValue ?? '(none)') : '(none)';
    if (oldRole !== 'superadmin' && !dryRun) {
      const up = await api('PATCH', DOCS + '/profiles/' + uid + '/private/authority?updateMask.fieldPaths=role', { fields: { role: { stringValue: 'superadmin' } } });
      if (!up.ok) { console.log(email + ': authority update failed HTTP ' + up.status + ' ' + (up.j?.error?.message || '')); failed = true; continue; }
    }
    console.log(email + ': uid ' + uid + ' role ' + oldRole + ' -> superadmin' + (oldRole === 'superadmin' ? ' (unchanged)' : ''));
  }
}
process.exit(failed ? 1 : 0);
