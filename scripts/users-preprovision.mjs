#!/usr/bin/env node
// Pre-provision a user who has not signed in yet (e.g. an owner in prod before the Worker bootstrap is live):
// creates the Firebase Auth user (verified email, no password) with the sign-in provider pre-linked, then
// profiles/{uid} (active), accounts/{uid} and, with --admin, is_admin + private/authority superadmin.
// With one account per email (the default) and the provider pre-linked, the user's first Google sign-in
// opens exactly this uid. Refuses if a user with that email already exists; creates documents only if absent.
// Usage: node scripts/users-preprovision.mjs --project <dev|prod> --email <address> --google-sub <id>
//          [--apple-sub <id>] [--name "Display Name"] [--admin] [--dry-run]
//   --google-sub  the Google account id (the same in every Firebase project). Get it from a project where
//                 the user already signed in: node scripts/users-preprovision.mjs --print-google-sub --project dev --email X
import { randomBytes } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { arg, connect, normalizeEmail } from './lib/firebase-admin-rest.mjs';

export function newUid() {
  const abc = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  return Array.from(randomBytes(28), (b) => abc[b % 62]).join('');
}

/** Identity Toolkit batchCreate record + the documents to create. Pure (tested). */
export function provisionPlan({ uid, email, name, googleSub, appleSub, admin, now }) {
  const providers = [];
  if (googleSub) providers.push({ providerId: 'google.com', rawId: String(googleSub), email, displayName: name });
  if (appleSub) providers.push({ providerId: 'apple.com', rawId: String(appleSub), email });
  const auth = { localId: uid, email, emailVerified: true, displayName: name, providerUserInfo: providers };
  const docs = [
    { path: 'profiles/' + uid, fields: { id: uid, display_name: name.slice(0, 40), bio: '', avatar_url: '', status: 'active', is_admin: !!admin, created_at: now } },
    { path: 'accounts/' + uid, fields: { email, created_at: now, last_login_at: now } },
  ];
  if (admin) docs.push({ path: 'profiles/' + uid + '/private/authority', fields: { role: 'superadmin' } });
  return { auth, docs };
}

async function main() {
  const args = process.argv.slice(2);
  const email = normalizeEmail(arg(args, '--email'));
  const c = await connect(arg(args, '--project'));
  if (args.includes('--print-google-sub')) {
    const u = await c.lookupEmail(email);
    const g = (u?.providerUserInfo || []).find((p) => p.providerId === 'google.com');
    if (!g) { console.error('no google.com provider for that email in ' + c.project); process.exit(3); }
    console.log(g.rawId);
    return;
  }
  const googleSub = arg(args, '--google-sub');
  const appleSub = arg(args, '--apple-sub');
  if (!googleSub && !appleSub) { console.error('--google-sub or --apple-sub is required (otherwise sign-in would not link)'); process.exit(2); }
  if (await c.lookupEmail(email)) { console.error('a Firebase Auth user with that email already exists in ' + c.project + '; use users-approve.mjs'); process.exit(3); }
  const name = arg(args, '--name') || email.split('@')[0];
  const plan = provisionPlan({ uid: newUid(), email, name, googleSub, appleSub, admin: args.includes('--admin'), now: new Date() });
  if (args.includes('--dry-run')) { console.log('dry run, uid ' + plan.auth.localId + ', providers ' + plan.auth.providerUserInfo.map((p) => p.providerId).join(',') + ', docs ' + plan.docs.map((d) => d.path.split('/')[0] + (d.path.endsWith('authority') ? '/authority' : '')).join(',')); return; }
  await c.createAuthUser(plan.auth);
  for (const d of plan.docs) await c.setFields(d.path, d.fields, { exists: false });
  const u = await c.lookupEmail(email);
  const p = await c.getDoc('profiles/' + u.localId);
  const a = await c.getDoc('profiles/' + u.localId + '/private/authority');
  console.log('project ' + c.project + ', uid ' + u.localId + ': verified=' + !!u.emailVerified + ' providers=' + (u.providerUserInfo || []).map((x) => x.providerId).join(',') + ' status=' + p.status + ' is_admin=' + p.is_admin + ' role=' + (a?.role || 'user'));
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  main().catch((e) => { console.error(e.message); process.exit(1); });
}
