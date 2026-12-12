/**
 * Firestore + Firebase Auth admin over REST with the Worker's service account
 * (FIREBASE_SERVICE_ACCOUNT_JSON), no SDK. Ported from Freestyle's worker/firestore-admin.ts.
 * Rules do not apply here: every caller checks who may do what first (server/context.js).
 */
import { accessToken, parseServiceAccount } from './fcm.js';
import { HttpError } from './http.js';

const FIRESTORE = 'https://firestore.googleapis.com/v1';

export { parseServiceAccount };

function root(sa) {
  return `projects/${sa.project_id}/databases/(default)/documents`;
}

function docName(sa, path) {
  const parts = String(path).split('/').filter(Boolean);
  if (!parts.length || parts.length % 2 !== 0) throw new Error('invalid_doc_path');
  return `${root(sa)}/${parts.map(encodeURIComponent).join('/')}`;
}

/** JS value -> Firestore Value. Date -> timestamp. */
export function toValue(value) {
  if (value === null || value === undefined) return { nullValue: null };
  if (value instanceof Date) return { timestampValue: value.toISOString() };
  if (typeof value === 'boolean') return { booleanValue: value };
  if (typeof value === 'number') return Number.isInteger(value) ? { integerValue: String(value) } : { doubleValue: value };
  if (typeof value === 'string') return { stringValue: value };
  if (Array.isArray(value)) return { arrayValue: { values: value.map(toValue) } };
  if (typeof value === 'object') {
    const fields = {};
    for (const [k, v] of Object.entries(value)) if (v !== undefined) fields[k] = toValue(v);
    return { mapValue: { fields } };
  }
  return { stringValue: String(value) };
}

/** Firestore Value -> JS value. Timestamps become ISO strings. */
export function fromValue(field) {
  if (!field) return undefined;
  if ('nullValue' in field) return null;
  if ('booleanValue' in field) return field.booleanValue;
  if ('integerValue' in field) return Number(field.integerValue);
  if ('doubleValue' in field) return field.doubleValue;
  if ('timestampValue' in field) return new Date(field.timestampValue).toISOString();
  if ('stringValue' in field) return field.stringValue;
  if ('arrayValue' in field) return (field.arrayValue.values || []).map(fromValue);
  if ('mapValue' in field) {
    const out = {};
    for (const [k, v] of Object.entries(field.mapValue.fields || {})) out[k] = fromValue(v);
    return out;
  }
  return undefined;
}

export function fieldsOf(doc) {
  const out = {};
  for (const [k, v] of Object.entries(doc?.fields || {})) out[k] = fromValue(v);
  return out;
}

function encodeFields(data) {
  const fields = {};
  for (const [k, v] of Object.entries(data)) if (v !== undefined) fields[k] = toValue(v);
  return fields;
}

function fieldPath(key) {
  return /^[A-Za-z_][A-Za-z_0-9]*$/.test(key) ? key : `\`${key.replace(/[`\\]/g, '\\$&')}\``;
}

async function call(sa, url, init = {}) {
  const token = await accessToken(sa);
  return fetch(url, {
    ...init,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...(init.headers || {}) },
  });
}

export async function getDocument(sa, path) {
  const res = await call(sa, `${FIRESTORE}/${docName(sa, path)}`);
  if (res.status === 404) return null;
  if (!res.ok) throw new HttpError(502, 'firestore_get_failed', { status: res.status, path });
  return fieldsOf(await res.json());
}

/**
 * Atomic commit. Each write: { path, data, merge?, deleteFields?, exists? (precondition) }
 * or { path, delete: true }. At most 500 writes per call (Firestore limit; callers chunk).
 */
export async function commitWrites(sa, writes) {
  if (!writes.length) return;
  const body = {
    writes: writes.map((w) => {
      if (w.delete) return { delete: docName(sa, w.path) };
      return {
        update: { name: docName(sa, w.path), fields: encodeFields(w.data || {}) },
        ...(w.merge ? { updateMask: { fieldPaths: [...Object.keys(w.data || {}), ...(w.deleteFields || [])].map(fieldPath) } } : {}),
        ...(typeof w.exists === 'boolean' ? { currentDocument: { exists: w.exists } } : {}),
      };
    }),
  };
  const res = await call(sa, `${FIRESTORE}/${root(sa)}:commit`, { method: 'POST', body: JSON.stringify(body) });
  if (res.ok) return;
  const status = (await res.json().catch(() => ({})))?.error?.status;
  if (res.status === 409 || status === 'ALREADY_EXISTS' || status === 'FAILED_PRECONDITION' || status === 'ABORTED') {
    throw new HttpError(409, 'conflict');
  }
  throw new HttpError(502, 'firestore_commit_failed', { status: res.status });
}

/** Many writes in commits of 450 (not atomic across chunks). */
export async function commitInChunks(sa, writes) {
  for (let i = 0; i < writes.length; i += 450) await commitWrites(sa, writes.slice(i, i + 450));
}

export function setDocument(sa, path, data, { merge = false } = {}) {
  return commitWrites(sa, [{ path, data, merge }]);
}

export function deleteDocuments(sa, paths) {
  return commitInChunks(sa, [...new Set(paths)].map((path) => ({ path, delete: true })));
}

const OPS = { '==': 'EQUAL', in: 'IN', '>=': 'GREATER_THAN_OR_EQUAL', '<': 'LESS_THAN', '!=': 'NOT_EQUAL' };

/**
 * Query one collection: filters [[field, op, value]] (op ==, in, >=, <, !=), optional orderBy
 * [field, 'asc'|'desc'] and limit. Returns [{ id, path, data }].
 */
export async function runQuery(sa, collectionId, { filters = [], orderBy = null, limit = 0 } = {}) {
  const where = filters.map(([field, op, value]) => ({
    fieldFilter: { field: { fieldPath: fieldPath(field) }, op: OPS[op], value: toValue(value) },
  }));
  const structuredQuery = {
    from: [{ collectionId }],
    ...(where.length === 1 ? { where: where[0] } : where.length ? { where: { compositeFilter: { op: 'AND', filters: where } } } : {}),
    ...(orderBy ? { orderBy: [{ field: { fieldPath: fieldPath(orderBy[0]) }, direction: orderBy[1] === 'desc' ? 'DESCENDING' : 'ASCENDING' }] } : {}),
    ...(limit ? { limit } : {}),
  };
  const res = await call(sa, `${FIRESTORE}/${root(sa)}:runQuery`, { method: 'POST', body: JSON.stringify({ structuredQuery }) });
  if (!res.ok) throw new HttpError(502, 'firestore_query_failed', { status: res.status, collectionId });
  const rows = await res.json();
  const prefix = `${root(sa)}/`;
  return (rows || [])
    .filter((r) => r.document)
    .map((r) => {
      const path = r.document.name.startsWith(prefix) ? r.document.name.slice(prefix.length) : r.document.name;
      return { id: path.split('/').pop(), path, data: fieldsOf(r.document) };
    });
}

/** Equality query with an IN list longer than Firestore's 30 values: chunked. */
export async function queryIn(sa, collectionId, field, values, extra = []) {
  const unique = [...new Set(values.filter(Boolean).map(String))];
  const out = [];
  for (let i = 0; i < unique.length; i += 30) {
    out.push(...(await runQuery(sa, collectionId, { filters: [[field, 'in', unique.slice(i, i + 30)], ...extra] })));
  }
  return out;
}

// ---- Firebase Auth admin (Identity Toolkit) ----

function identityUrl(sa, op) {
  return `https://identitytoolkit.googleapis.com/v1/projects/${encodeURIComponent(sa.project_id)}/accounts:${op}`;
}

/** Delete the Auth user; a user that is already gone is fine. */
export async function deleteAuthUser(sa, uid) {
  const res = await call(sa, identityUrl(sa, 'delete'), { method: 'POST', body: JSON.stringify({ localId: uid }) });
  if (res.ok) return true;
  const msg = (await res.json().catch(() => ({})))?.error?.message || '';
  if (/USER_NOT_FOUND/.test(msg)) return false;
  throw new HttpError(502, 'auth_delete_failed', { status: res.status });
}

/** Auth records by uid: [{ uid, email, emailVerified, displayName }]. */
export async function lookupAuthUsers(sa, uids) {
  if (!uids.length) return [];
  const res = await call(sa, identityUrl(sa, 'lookup'), { method: 'POST', body: JSON.stringify({ localId: uids }) });
  if (!res.ok) throw new HttpError(502, 'auth_lookup_failed', { status: res.status });
  const data = await res.json().catch(() => ({}));
  return (data.users || []).map((u) => ({
    uid: u.localId,
    email: u.email || null,
    emailVerified: u.emailVerified === true,
    displayName: u.displayName || null,
  }));
}
