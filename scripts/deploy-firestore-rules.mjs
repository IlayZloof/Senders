// Deploy firestore.rules (+ composite indexes) with the Firebase Rules / Firestore Admin REST APIs.
// Auth: a service-account JSON from env SA_JSON (CI secret) or the file in env SA_FILE. No dependencies.
// Usage: node scripts/deploy-firestore-rules.mjs --project <alias|id> [--dry-run]
// Aliases come from .firebaserc (prod -> senders-aviz; dev -> senders-aviz-dev).
// Same script as Freestyle (fs-admin/scripts/deploy-firestore-rules.mjs); Senders adds a placeholder guard (a __MISSING_ alias is never deployed) and refuses a
// service account of another project.
import { readFileSync } from 'node:fs';
import { createSign } from 'node:crypto';

const args = process.argv.slice(2);
const arg = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : undefined; };
const dryRun = args.includes('--dry-run');
const alias = arg('--project');
if (!alias) { console.error('missing --project'); process.exit(2); }
const projects = JSON.parse(readFileSync('.firebaserc', 'utf8')).projects || {};
const project = projects[alias] || alias;
if (/^__MISSING_/.test(project)) {
  console.error(`project for "${alias}" is not configured yet (${project} in .firebaserc): create the Firebase project first`);
  process.exit(2);
}
const fb = JSON.parse(readFileSync('firebase.json', 'utf8')).firestore;
const rulesFile = fb.rules;
const rules = readFileSync(rulesFile, 'utf8');

const sa = JSON.parse(process.env.SA_JSON || readFileSync(process.env.SA_FILE, 'utf8'));
// FIREBASE_SERVICE_ACCOUNT_DEV must never touch prod (and the other way round).
if (sa.project_id && sa.project_id !== project) {
  console.error(`service account is for project ${sa.project_id}, not ${project} ("${alias}"): wrong secret?`);
  process.exit(2);
}
const b64u = (s) => Buffer.from(s).toString('base64url');

async function accessToken() {
  const now = Math.floor(Date.now() / 1000);
  const head = b64u(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claim = b64u(JSON.stringify({
    iss: sa.client_email, scope: 'https://www.googleapis.com/auth/cloud-platform',
    aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600,
  }));
  const sig = createSign('RSA-SHA256').update(`${head}.${claim}`).sign(sa.private_key, 'base64url');
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${head}.${claim}.${sig}` }),
  });
  const j = await r.json();
  if (!r.ok) throw new Error(`token: ${r.status} ${j.error_description || j.error}`);
  return j.access_token;
}

const token = await accessToken();
async function api(method, url, body) {
  const r = await fetch(url, {
    method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const j = await r.json().catch(() => ({}));
  return { ok: r.ok, status: r.status, j };
}
const fail = (what, res) => { console.error(`${what}: HTTP ${res.status} ${res.j?.error?.message || ''}`); process.exit(1); };

const RULES = `https://firebaserules.googleapis.com/v1/projects/${project}`;
const releaseName = `projects/${project}/releases/cloud.firestore`;
console.log(`project ${project} (${alias}), service account ${sa.client_email}${dryRun ? ', DRY RUN' : ''}`);

// Current release + its source
const cur = await api('GET', `https://firebaserules.googleapis.com/v1/${releaseName}`);
if (!cur.ok && cur.status !== 404) fail('get release', cur);
let liveSource = null;
if (cur.ok) {
  const rs = await api('GET', `https://firebaserules.googleapis.com/v1/${cur.j.rulesetName}`);
  if (!rs.ok) fail('get live ruleset', rs);
  liveSource = rs.j.source.files.map((f) => f.content).join('\n');
  console.log(`live release -> ${cur.j.rulesetName} (updated ${cur.j.updateTime}); same as ${rulesFile}: ${liveSource === rules}`);
} else console.log('no cloud.firestore release yet');

if (!dryRun) {
  const created = await api('POST', `${RULES}/rulesets`, { source: { files: [{ name: rulesFile, content: rules }] } });
  if (!created.ok) fail('create ruleset (compile)', created);
  const rel = { name: releaseName, rulesetName: created.j.name };
  const upd = cur.ok
    ? await api('PATCH', `https://firebaserules.googleapis.com/v1/${releaseName}`, { release: rel })
    : await api('POST', `${RULES}/releases`, rel);
  if (!upd.ok) fail('update release', upd);
  const check = await api('GET', `https://firebaserules.googleapis.com/v1/${releaseName}`);
  if (!check.ok || check.j.rulesetName !== created.j.name) fail('verify release', check);
  console.log(`released ${created.j.name} as cloud.firestore`);
}

// Composite indexes (firestore.indexes.json)
const idx = JSON.parse(readFileSync(fb.indexes, 'utf8'));
if (!idx.indexes?.length) console.log(`indexes: none in ${fb.indexes}, nothing to deploy`);
for (const ix of idx.indexes || []) {
  const url = `https://firestore.googleapis.com/v1/projects/${project}/databases/(default)/collectionGroups/${ix.collectionGroup}/indexes`;
  const body = { queryScope: ix.queryScope || 'COLLECTION', fields: ix.fields };
  if (dryRun) { console.log(`indexes: would create ${ix.collectionGroup} ${JSON.stringify(ix.fields)}`); continue; }
  const r = await api('POST', url, body);
  if (r.ok) console.log(`indexes: creating ${ix.collectionGroup}`);
  else if (r.status === 409) console.log(`indexes: ${ix.collectionGroup} already exists`);
  else if (r.status === 403) console.log(`indexes: SKIPPED ${ix.collectionGroup} - service account lacks Firestore index permission (HTTP 403)`);
  else fail(`create index ${ix.collectionGroup}`, r);
}
if (idx.fieldOverrides?.length) console.log('indexes: fieldOverrides are not deployed by this script (deploy them with the Firebase CLI)');
