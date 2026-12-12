/**
 * Test doubles for the Worker: an in-memory Firestore REST API (get / commit / runQuery), Identity
 * Toolkit (delete / lookup), the OAuth token endpoint, the securetoken JWKS (real RS256 Firebase-style
 * ID tokens signed with a test key), FCM / APNs / IID endpoints, and an R2 bucket binding.
 */
import { vi } from 'vitest';
import { SignJWT, exportJWK, generateKeyPair } from 'jose';
import { fieldsOf, fromValue, toValue } from '../../server/firestore.js';

export const PROJECT = 'senders-test';
const ROOT = `projects/${PROJECT}/databases/(default)/documents`;

let keys = null;
export async function testKeys() {
  if (keys) return keys;
  const { publicKey, privateKey } = await generateKeyPair('RS256', { extractable: true });
  const jwk = { ...(await exportJWK(publicKey)), kid: 'test-kid', alg: 'RS256', use: 'sig' };
  const pair = await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign', 'verify'],
  );
  const der = Buffer.from(await crypto.subtle.exportKey('pkcs8', pair.privateKey)).toString('base64');
  const pem = `-----BEGIN PRIVATE KEY-----\n${der.match(/.{1,64}/g).join('\n')}\n-----END PRIVATE KEY-----\n`;
  const saJson = JSON.stringify({ type: 'service_account', project_id: PROJECT, client_email: `worker@${PROJECT}.iam.gserviceaccount.com`, private_key: pem });
  keys = { privateKey, jwk, saJson };
  return keys;
}

/** A Firebase-style ID token for `uid` (project PROJECT unless overridden). */
export async function idToken(uid, { email = `${uid}@test.dev`, emailVerified = true, project = PROJECT, name } = {}) {
  const { privateKey } = await testKeys();
  return new SignJWT({ email, email_verified: emailVerified, ...(name ? { name } : {}) })
    .setProtectedHeader({ alg: 'RS256', kid: 'test-kid' })
    .setIssuer(`https://securetoken.google.com/${project}`)
    .setAudience(project)
    .setSubject(uid)
    .setIssuedAt()
    .setExpirationTime('1h')
    .sign(privateKey);
}

function matches(data, filter) {
  if (filter.compositeFilter) return filter.compositeFilter.filters.every((f) => matches(data, f));
  const { field, op, value } = filter.fieldFilter;
  const actual = data[field.fieldPath.replace(/`/g, '')];
  const expected = fromValue(value);
  if (op === 'EQUAL') return actual === expected || (actual === undefined && expected === null);
  if (op === 'IN') return expected.includes(actual);
  if (op === 'NOT_EQUAL') return actual !== expected;
  throw new Error(`fake runQuery: op ${op}`);
}

/**
 * fetch mock + state. `docs` seeds Firestore: { 'profiles/u1': { ...plain fields } } (Date -> timestamp).
 * Options: authUsers [{ uid, email }], deadFcm [tokens], deadApns [tokens].
 */
export function fakeGoogle({ docs = {}, authUsers = [], deadFcm = [], deadApns = [] } = {}) {
  const store = new Map();
  for (const [path, data] of Object.entries(docs)) store.set(path, toValue(data).mapValue.fields);
  const auth = new Map(authUsers.map((u) => [u.uid, u]));
  const calls = [];
  const deletedAuth = [];

  const read = (path) => (store.has(path) ? fieldsOf({ fields: store.get(path) }) : null);
  const pathOf = (name) => name.slice(ROOT.length + 1).split('/').map(decodeURIComponent).join('/');

  const fetchMock = vi.fn(async (url, init = {}) => {
    const u = String(url);
    const method = init.method || 'GET';
    let body = init.body;
    if (typeof body === 'string' && body.startsWith('{')) body = JSON.parse(body);
    calls.push({ url: u, method, body, headers: init.headers || {} });

    if (u.startsWith('https://www.googleapis.com/service_accounts/v1/jwk/securetoken')) {
      return Response.json({ keys: [(await testKeys()).jwk] });
    }
    if (u.startsWith('https://oauth2.googleapis.com/token')) return Response.json({ access_token: 'ya29.test', expires_in: 3600 });

    const fs = `https://firestore.googleapis.com/v1/${ROOT}`;
    if (u === `${fs}:commit`) {
      const pending = new Map(store);
      for (const w of body.writes) {
        if (w.delete) {
          pending.delete(pathOf(w.delete));
          continue;
        }
        const path = pathOf(w.update.name);
        if (w.currentDocument && 'exists' in w.currentDocument && pending.has(path) !== w.currentDocument.exists) {
          return Response.json({ error: { status: w.currentDocument.exists ? 'NOT_FOUND' : 'ALREADY_EXISTS' } }, { status: 409 });
        }
        if (w.updateMask) {
          const next = { ...(pending.get(path) || {}) };
          for (const fp of w.updateMask.fieldPaths) {
            const key = fp.replace(/`/g, '');
            if (key in w.update.fields) next[key] = w.update.fields[key];
            else delete next[key];
          }
          pending.set(path, next);
        } else pending.set(path, w.update.fields);
      }
      store.clear();
      for (const [k, v] of pending) store.set(k, v);
      return Response.json({ writeResults: [] });
    }
    if (u === `${fs}:runQuery`) {
      const q = body.structuredQuery;
      const collection = q.from[0].collectionId;
      let rows = [...store.keys()]
        .filter((p) => p.split('/').length === 2 && p.startsWith(`${collection}/`))
        .map((p) => ({ path: p, data: read(p) }))
        .filter((r) => !q.where || matches(r.data, q.where));
      if (q.orderBy) {
        const { field, direction } = q.orderBy[0];
        rows.sort((a, b) => (a.data[field.fieldPath] > b.data[field.fieldPath] ? 1 : -1) * (direction === 'DESCENDING' ? -1 : 1));
      }
      if (q.limit) rows = rows.slice(0, q.limit);
      return Response.json(rows.map((r) => ({ document: { name: `${ROOT}/${r.path}`, fields: store.get(r.path) } })));
    }
    if (u.startsWith(`${fs}/`) && method === 'GET') {
      const path = u.slice(fs.length + 1).split('/').map(decodeURIComponent).join('/');
      return store.has(path) ? Response.json({ name: `${ROOT}/${path}`, fields: store.get(path) }) : new Response('{}', { status: 404 });
    }

    if (u.includes('identitytoolkit.googleapis.com') && u.endsWith('accounts:delete')) {
      deletedAuth.push(body.localId);
      if (!auth.has(body.localId)) return Response.json({ error: { message: 'USER_NOT_FOUND' } }, { status: 400 });
      auth.delete(body.localId);
      return Response.json({});
    }
    if (u.includes('identitytoolkit.googleapis.com') && u.endsWith('accounts:lookup')) {
      return Response.json({ users: (body.localId || []).filter((id) => auth.has(id)).map((id) => ({ localId: id, email: auth.get(id).email })) });
    }

    if (u.startsWith('https://iid.googleapis.com/iid/v1:batchImport')) {
      return Response.json({ results: [{ apns_token: body.apns_tokens[0], status: 'OK', registration_token: 'fcm-from-apns-bbbbbbbbbbbbbbbb' }] });
    }
    if (u.includes('fcm.googleapis.com/v1/projects/')) {
      if (deadFcm.includes(body.message.token)) {
        return Response.json({ error: { status: 'NOT_FOUND', details: [{ errorCode: 'UNREGISTERED' }] } }, { status: 404 });
      }
      return Response.json({ name: 'projects/x/messages/1' });
    }
    if (u.startsWith('https://api.push.apple.com/3/device/') || u.startsWith('https://api.sandbox.push.apple.com/3/device/')) {
      if (deadApns.some((t) => u.endsWith(t))) return Response.json({ reason: 'Unregistered' }, { status: 410 });
      return new Response(null, { status: 200 });
    }
    return new Response(`fake: no route for ${method} ${u}`, { status: 599 });
  });

  return { fetchMock, calls, read, store, deletedAuth, paths: () => [...store.keys()].sort() };
}

/** Minimal R2Bucket binding: put / get (with range) / head / list / delete. */
export function fakeBucket(initial = {}) {
  const objects = new Map();
  const meta = (key, o) => ({
    key,
    size: o.bytes.length,
    etag: `e-${key}`,
    httpEtag: `"e-${key}"`,
    httpMetadata: o.httpMetadata || {},
    writeHttpMetadata(headers) {
      if (o.httpMetadata?.contentType) headers.set('content-type', o.httpMetadata.contentType);
      if (o.httpMetadata?.cacheControl) headers.set('cache-control', o.httpMetadata.cacheControl);
    },
  });
  for (const [key, text] of Object.entries(initial)) objects.set(key, { bytes: new TextEncoder().encode(text), httpMetadata: { contentType: 'video/mp4' } });
  return {
    objects,
    async put(key, body, opts = {}) {
      const bytes = new Uint8Array(await new Response(body).arrayBuffer());
      objects.set(key, { bytes, httpMetadata: opts.httpMetadata, customMetadata: opts.customMetadata });
      return meta(key, objects.get(key));
    },
    async head(key) {
      return objects.has(key) ? meta(key, objects.get(key)) : null;
    },
    async get(key, opts = {}) {
      const o = objects.get(key);
      if (!o) return null;
      let bytes = o.bytes;
      let range;
      const header = opts.range?.get?.('range');
      const m = header && /^bytes=(\d*)-(\d*)$/.exec(header);
      if (m) {
        const start = m[1] === '' ? bytes.length - Number(m[2]) : Number(m[1]);
        const end = m[1] !== '' && m[2] !== '' ? Number(m[2]) : bytes.length - 1;
        range = { offset: start, length: end - start + 1 };
        bytes = bytes.slice(start, end + 1);
      }
      return { ...meta(key, o), range, body: new Response(bytes).body };
    },
    async list({ prefix = '' } = {}) {
      return { objects: [...objects.keys()].filter((k) => k.startsWith(prefix)).map((key) => ({ key })), truncated: false };
    },
    async delete(keysToDelete) {
      for (const k of [].concat(keysToDelete)) objects.delete(k);
    },
  };
}
