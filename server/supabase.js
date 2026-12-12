/**
 * Supabase helpers for the Cloudflare Worker (worker.js). Uses plain fetch against the Supabase
 * REST / Auth / Storage APIs with the service_role key, which only ever lives in the Worker:
 *   SUPABASE_URL               Worker secret (or var): https://<ref>.supabase.co
 *   SUPABASE_SERVICE_ROLE_KEY  Worker secret
 * docs/native-apps.md "Worker secrets".
 */

export class HttpError extends Error {
  constructor(status, code, detail) {
    super(code);
    this.status = status;
    this.code = code;
    this.detail = detail;
  }
}

export function supabaseConfig(env) {
  const url = String(env?.SUPABASE_URL || '').replace(/\/+$/, '');
  const key = String(env?.SUPABASE_SERVICE_ROLE_KEY || '');
  if (!url || !key) return null;
  return { url, key };
}

export function requireSupabase(env) {
  const cfg = supabaseConfig(env);
  if (!cfg) throw new HttpError(503, 'not_configured', 'SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY Worker secrets are not set');
  return cfg;
}

function serviceHeaders(cfg, extra = {}) {
  return {
    apikey: cfg.key,
    authorization: `Bearer ${cfg.key}`,
    ...extra,
  };
}

export function bearerToken(request) {
  const header = request.headers.get('authorization') || '';
  const m = /^Bearer\s+(.+)$/i.exec(header.trim());
  return m ? m[1].trim() : '';
}

/**
 * The user behind a Supabase access token (asks Supabase Auth, so revoked/expired tokens fail).
 * Throws HttpError 401 when there is no valid token.
 */
export async function verifyUser(request, cfg) {
  const token = bearerToken(request);
  if (!token) throw new HttpError(401, 'unauthenticated');
  const res = await fetch(`${cfg.url}/auth/v1/user`, {
    headers: { apikey: cfg.key, authorization: `Bearer ${token}` },
  });
  if (!res.ok) throw new HttpError(401, 'unauthenticated');
  const user = await res.json().catch(() => null);
  if (!user?.id) throw new HttpError(401, 'unauthenticated');
  return user;
}

/** PostgREST call with the service role. `path` like '/rest/v1/profiles?id=eq.x'. */
export async function rest(cfg, path, { method = 'GET', body, prefer } = {}) {
  const res = await fetch(`${cfg.url}${path}`, {
    method,
    headers: serviceHeaders(cfg, {
      'content-type': 'application/json',
      ...(prefer ? { prefer } : {}),
    }),
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  if (!res.ok) throw new HttpError(502, 'supabase_error', { status: res.status, path: path.split('?')[0], data });
  return data;
}

export function rpc(cfg, fn, args) {
  return rest(cfg, `/rest/v1/rpc/${fn}`, { method: 'POST', body: args || {} });
}

/** The caller's profile row (is_admin / status), or null. */
export async function getProfile(cfg, userId) {
  const rows = await rest(cfg, `/rest/v1/profiles?select=id,display_name,email,is_admin,status&id=eq.${encodeURIComponent(userId)}`);
  return Array.isArray(rows) && rows[0] ? rows[0] : null;
}

export function isActiveAdmin(profile) {
  return Boolean(profile && profile.is_admin === true && profile.status === 'active');
}

/** All object paths under `prefix/` in a bucket (one level: uploads are `<user id>/<file>`). */
export async function listObjects(cfg, bucket, prefix) {
  const paths = [];
  const limit = 1000;
  for (let offset = 0; offset < 100_000; offset += limit) {
    const res = await fetch(`${cfg.url}/storage/v1/object/list/${encodeURIComponent(bucket)}`, {
      method: 'POST',
      headers: serviceHeaders(cfg, { 'content-type': 'application/json' }),
      body: JSON.stringify({ prefix, limit, offset, sortBy: { column: 'name', order: 'asc' } }),
    });
    if (!res.ok) throw new HttpError(502, 'storage_list_failed', { status: res.status });
    const items = await res.json();
    for (const item of items || []) {
      // Folders come back with id null; uploads are flat, so only files are collected.
      if (item?.name && item.id) paths.push(`${prefix}/${item.name}`);
    }
    if (!items || items.length < limit) break;
  }
  return paths;
}

export async function removeObjects(cfg, bucket, paths) {
  let removed = 0;
  for (let i = 0; i < paths.length; i += 100) {
    const chunk = paths.slice(i, i + 100);
    const res = await fetch(`${cfg.url}/storage/v1/object/${encodeURIComponent(bucket)}`, {
      method: 'DELETE',
      headers: serviceHeaders(cfg, { 'content-type': 'application/json' }),
      body: JSON.stringify({ prefixes: chunk }),
    });
    if (!res.ok) throw new HttpError(502, 'storage_delete_failed', { status: res.status });
    const out = await res.json().catch(() => []);
    removed += Array.isArray(out) ? out.length : chunk.length;
  }
  return removed;
}

/** Path inside `bucket` from a public/signed Storage URL, or '' when it is not one. */
export function storagePathFromUrl(url, bucket) {
  const raw = String(url || '');
  const m = new RegExp(`/storage/v1/object/(?:public|sign|authenticated)/${bucket}/([^?#]+)`).exec(raw);
  if (!m) return '';
  try {
    return decodeURIComponent(m[1]);
  } catch {
    return m[1];
  }
}
