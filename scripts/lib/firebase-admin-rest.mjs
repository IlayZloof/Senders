// Shared helpers for the user-admin scripts (scripts/users-*.mjs, workflow users-admin.yml).
// Dependency-free: Google OAuth with the service account (JWT bearer), then Identity Toolkit + Firestore REST.
// Service account: FIREBASE_SERVICE_ACCOUNT_JSON (JSON text), SA_JSON (same, as in approve-owners.yml) or
// GOOGLE_APPLICATION_CREDENTIALS (path to the JSON file). Never logs key material.
import { readFileSync, existsSync } from 'node:fs';
import { createSign } from 'node:crypto';

export const ADMIN_ROLES = ['admin', 'superadmin'];
const EMAIL_RE = /^[^\s@#]+@[^\s@#]+\.[^\s@#]+$/;

/** --name value (or null). */
export function arg(args, name) {
  const i = args.indexOf(name);
  return i >= 0 && i + 1 < args.length && !args[i + 1].startsWith('--') ? args[i + 1] : null;
}

export function normalizeEmail(email) {
  const e = String(email || '').trim().toLowerCase();
  if (!EMAIL_RE.test(e)) throw new Error('not a single email address');
  return e;
}

/** dev|prod|default alias (.firebaserc) or a literal project id. */
export function resolveProject(alias) {
  if (!alias) throw new Error('--project <dev|prod> is required');
  const rc = existsSync('.firebaserc') ? JSON.parse(readFileSync('.firebaserc', 'utf8')).projects || {} : {};
  return rc[alias] || alias;
}

export function loadServiceAccount(env = process.env) {
  let text = env.FIREBASE_SERVICE_ACCOUNT_JSON || env.SA_JSON || '';
  if (!text && env.GOOGLE_APPLICATION_CREDENTIALS) text = readFileSync(env.GOOGLE_APPLICATION_CREDENTIALS, 'utf8');
  const sa = text ? JSON.parse(text) : {};
  if (!sa.client_email || !sa.private_key) throw new Error('service account not set (FIREBASE_SERVICE_ACCOUNT_JSON, SA_JSON or GOOGLE_APPLICATION_CREDENTIALS)');
  return sa;
}

/** Firestore REST value <-> plain JS (the types the profile docs use). */
export function toValue(v) {
  if (v === null || v === undefined) return { nullValue: null };
  if (v instanceof Date) return { timestampValue: v.toISOString() };
  if (typeof v === 'boolean') return { booleanValue: v };
  if (typeof v === 'number') return Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v };
  return { stringValue: String(v) };
}
export function fromValue(v) {
  if (!v) return undefined;
  if ('stringValue' in v) return v.stringValue;
  if ('booleanValue' in v) return v.booleanValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return v.doubleValue;
  if ('timestampValue' in v) return v.timestampValue;
  if ('nullValue' in v) return null;
  return undefined;
}
export function toFields(obj) {
  return Object.fromEntries(Object.entries(obj).map(([k, v]) => [k, toValue(v)]));
}
export function fromFields(fields = {}) {
  return Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, fromValue(v)]));
}

/** Connected client for one project: { project, api, docs helpers, auth helpers }. */
export async function connect(alias, env = process.env) {
  const project = resolveProject(alias);
  const sa = loadServiceAccount(env);
  if (sa.project_id && sa.project_id !== project) throw new Error('service account is for another project; refusing');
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
  const IDT = 'https://identitytoolkit.googleapis.com/v1/projects/' + project;
  const DOCS = 'https://firestore.googleapis.com/v1/projects/' + project + '/databases/(default)/documents';
  const must = (r, what) => { if (!r.ok) throw new Error(what + ': HTTP ' + r.status + ' ' + (r.j?.error?.message || '')); return r.j; };

  return {
    project,
    api,
    async lookupEmail(email) {
      const j = must(await api('POST', IDT + '/accounts:lookup', { email: [normalizeEmail(email)] }), 'auth lookup');
      return (j.users || [])[0] || null;
    },
    async listAuthUsers() {
      const out = []; let page = '';
      do {
        const j = must(await api('GET', IDT + '/accounts:batchGet?maxResults=500' + (page ? '&nextPageToken=' + encodeURIComponent(page) : '')), 'auth list');
        out.push(...(j.users || [])); page = j.nextPageToken || '';
      } while (page);
      return out;
    },
    async createAuthUser(user) {
      const j = must(await api('POST', IDT + '/accounts:batchCreate', { users: [user] }), 'auth create');
      if (j.error?.length) throw new Error('auth create: ' + j.error.map((e) => e.message).join('; '));
    },
    /** null when missing. */
    async getDoc(path) {
      const r = await api('GET', DOCS + '/' + path);
      if (r.status === 404) return null;
      return fromFields(must(r, 'read ' + path.split('/')[0]).fields);
    },
    async listDocs(collection) {
      const out = {}; let page = '';
      do {
        const j = must(await api('GET', DOCS + '/' + collection + '?pageSize=300' + (page ? '&pageToken=' + encodeURIComponent(page) : '')), 'list ' + collection);
        for (const d of j.documents || []) out[d.name.split('/').pop()] = fromFields(d.fields);
        page = j.nextPageToken || '';
      } while (page);
      return out;
    },
    /** Set only the given fields. exists: true = must exist, false = must not exist, undefined = either. */
    async setFields(path, obj, { exists } = {}) {
      const mask = Object.keys(obj).map((k) => 'updateMask.fieldPaths=' + encodeURIComponent(k)).join('&');
      const pre = exists === undefined ? '' : '&currentDocument.exists=' + exists;
      must(await api('PATCH', DOCS + '/' + path + '?' + mask + pre, { fields: toFields(obj) }), 'write ' + path.split('/')[0]);
    },
  };
}

/** One row per Auth user (plus profile-only rows), no secrets. */
export function userRows(authUsers, profiles, roles = {}) {
  const rows = authUsers.map((u) => {
    const p = profiles[u.localId];
    return {
      uid: u.localId,
      email: u.email || null,
      email_verified: !!u.emailVerified,
      providers: (u.providerUserInfo || []).map((x) => x.providerId).join(',') || (u.passwordHash ? 'password' : ''),
      created: u.createdAt ? new Date(Number(u.createdAt)).toISOString() : null,
      status: p ? p.status ?? null : 'NO_PROFILE',
      is_admin: p ? p.is_admin === true : false,
      role: roles[u.localId] || 'user',
      name: p?.display_name || u.displayName || null,
    };
  });
  for (const uid of Object.keys(profiles)) {
    if (!authUsers.some((u) => u.localId === uid)) rows.push({ uid, email: null, email_verified: false, providers: '', created: null, status: profiles[uid].status ?? null, is_admin: profiles[uid].is_admin === true, role: roles[uid] || 'user', name: profiles[uid].display_name || null, note: 'NO_AUTH_USER' });
  }
  return rows;
}
