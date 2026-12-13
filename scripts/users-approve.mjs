#!/usr/bin/env node
// Approve one existing user, like the admin approval (server/admin.js handleUserStatus / handleUserRole).
// Usage: node scripts/users-approve.mjs --project <dev|prod> --email <address> [--admin] [--dry-run]
//   default  profiles/{uid}.status = 'active' (a regular user: is_admin / role untouched)
//   --admin  also profiles/{uid}.is_admin = true and profiles/{uid}/private/authority.role = 'superadmin'
// Never creates the profile (the user must have signed in once; see users-preprovision.mjs), never deletes,
// touches only that one user. Logs the uid and before/after values, not the email.
import { pathToFileURL } from 'node:url';
import { arg, connect, normalizeEmail } from './lib/firebase-admin-rest.mjs';

/** The writes approve() makes for a profile, or [] when nothing changes. Pure (tested). */
export function approvalPlan(profile, role, admin) {
  const plan = [];
  const fields = {};
  if (profile.status !== 'active') fields.status = 'active';
  if (admin && profile.is_admin !== true) fields.is_admin = true;
  if (Object.keys(fields).length) plan.push({ doc: 'profile', fields });
  if (admin && role !== 'superadmin') plan.push({ doc: 'authority', fields: { role: 'superadmin' } });
  return plan;
}

async function main() {
  const args = process.argv.slice(2);
  const email = normalizeEmail(arg(args, '--email'));
  const admin = args.includes('--admin');
  const dry = args.includes('--dry-run');
  const c = await connect(arg(args, '--project'));
  const user = await c.lookupEmail(email);
  if (!user) { console.error('no Firebase Auth user with that email in ' + c.project); process.exit(3); }
  const uid = user.localId;
  const pPath = 'profiles/' + uid;
  const aPath = pPath + '/private/authority';
  const profile = await c.getDoc(pPath);
  if (!profile) { console.error('uid ' + uid + ': no profiles doc (nothing created)'); process.exit(3); }
  const role = (await c.getDoc(aPath))?.role || 'user';
  console.log('project ' + c.project + ', uid ' + uid + ' before: status=' + profile.status + ' is_admin=' + (profile.is_admin === true) + ' role=' + role);
  const plan = approvalPlan(profile, role, admin);
  if (!plan.length) { console.log('unchanged'); return; }
  if (dry) { console.log('dry run, would write: ' + JSON.stringify(plan)); return; }
  for (const w of plan) await c.setFields(w.doc === 'profile' ? pPath : aPath, w.fields, w.doc === 'profile' ? { exists: true } : {});
  const after = await c.getDoc(pPath);
  const roleAfter = (await c.getDoc(aPath))?.role || 'user';
  console.log('uid ' + uid + ' after: status=' + after.status + ' is_admin=' + (after.is_admin === true) + ' role=' + roleAfter);
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  main().catch((e) => { console.error(e.message); process.exit(1); });
}
