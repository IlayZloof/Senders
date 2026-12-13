#!/usr/bin/env node
// List Firebase Auth users + profiles/{uid} (status, is_admin, private/authority role, providers) in one project.
// Usage: node scripts/users-list.mjs --project <dev|prod> [--json] [--pending] [--summary-md]
//   --json        full rows as JSON (uid, email, providers, created, status, is_admin, role, name)
//   --pending     only users whose status is not 'active'
//   --summary-md  markdown table with email + status only (for the GitHub job summary)
// Service account: see scripts/lib/firebase-admin-rest.mjs. Read-only.
import { pathToFileURL } from 'node:url';
import { arg, connect, userRows, ADMIN_ROLES } from './lib/firebase-admin-rest.mjs';

export function summaryMarkdown(project, rows) {
  const lines = ['### Users in ' + project + ' (' + rows.length + ')', '', '| email | status |', '|---|---|'];
  for (const r of rows) lines.push('| ' + (r.email || '(no email)') + ' | ' + r.status + (r.is_admin || ADMIN_ROLES.includes(r.role) ? ' (admin)' : '') + ' |');
  return lines.join('\n') + '\n';
}

async function main() {
  const args = process.argv.slice(2);
  const c = await connect(arg(args, '--project'));
  const [auth, profiles] = await Promise.all([c.listAuthUsers(), c.listDocs('profiles')]);
  const roles = {};
  for (const uid of Object.keys(profiles)) {
    const a = await c.getDoc('profiles/' + uid + '/private/authority');
    if (a?.role) roles[uid] = a.role;
  }
  let rows = userRows(auth, profiles, roles).sort((a, b) => String(a.created).localeCompare(String(b.created)));
  if (args.includes('--pending')) rows = rows.filter((r) => r.status !== 'active');
  if (args.includes('--summary-md')) process.stdout.write(summaryMarkdown(c.project, rows));
  else if (args.includes('--json')) console.log(JSON.stringify({ project: c.project, users: rows }, null, 2));
  else { console.log('project ' + c.project + ', ' + rows.length + ' user(s)'); console.table(rows); }
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  main().catch((e) => { console.error(e.message); process.exit(1); });
}
