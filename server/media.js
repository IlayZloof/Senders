/**
 * Reels videos and profile pictures on Cloudflare R2 (docs/native-apps.md "Media (R2)").
 *
 * Upload: PUT /api/media/upload?kind=video|avatar with the Firebase ID token in Authorization and the
 * raw file as the body. The Worker checks the token, that the account is approved, the type and the
 * Content-Length, picks the key itself (videos/<uid>/<uuid>.<ext>, avatars/<uid>/<uuid>.<ext>) and
 * streams the body straight into the R2 binding MEDIA. Chosen over S3 presigned URLs because it needs
 * no R2 API keys in the Worker, no bucket CORS, and the ID token already is the short-lived signed
 * credential (verified exactly like every other endpoint). Limit: the Workers request body cap
 * (100 MB on Free/Pro) is above the 40 MB video limit.
 *
 * Read: GET/HEAD /media/<key>, public, cacheable, with Range support (iOS video playback needs 206).
 * A Worker route keeps one origin per environment; an R2 public/custom domain could serve the same
 * keys later (MEDIA_PUBLIC_BASE) without changing stored keys.
 *
 * Bindings / vars: MEDIA (R2 bucket senders-media-prod / senders-media-dev), optional MEDIA_PUBLIC_BASE.
 */
import { HttpError } from './http.js';
import { requireApproved, requireCaller } from './context.js';

export const MAX_VIDEO_BYTES = 40 * 1024 * 1024;
export const MAX_AVATAR_BYTES = 2 * 1024 * 1024;

const KINDS = {
  video: {
    prefix: 'videos',
    max: MAX_VIDEO_BYTES,
    types: { 'video/mp4': 'mp4', 'video/quicktime': 'mov', 'video/webm': 'webm', 'video/3gpp': '3gp', 'video/3gpp2': '3g2' },
  },
  avatar: {
    prefix: 'avatars',
    max: MAX_AVATAR_BYTES,
    types: { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' },
  },
};

/** Keys the Worker ever writes or serves: <prefix>/<uid>/<file>. */
const KEY_RE = /^(videos|avatars)\/[A-Za-z0-9_-]{1,128}\/[A-Za-z0-9._-]{1,200}$/;

export function isMediaKey(key) {
  return KEY_RE.test(String(key || '')) && !String(key).includes('..');
}

export function requireMedia(env) {
  if (!env?.MEDIA) throw new HttpError(503, 'media_not_configured', 'R2 binding MEDIA missing');
  return env.MEDIA;
}

/** Public URL of a key: MEDIA_PUBLIC_BASE, else this Worker's origin + /media/. */
export function mediaUrl(env, request, key) {
  const base = String(env?.MEDIA_PUBLIC_BASE || '').replace(/\/+$/, '') || `${new URL(request.url).origin}/media`;
  return `${base}/${key.split('/').map(encodeURIComponent).join('/')}`;
}

/** The key inside a /media/ URL (ours, any origin), or ''. */
export function mediaKeyFromUrl(url) {
  const m = /\/media\/((?:videos|avatars)\/[^?#]+)/.exec(String(url || ''));
  if (!m) return '';
  let key;
  try {
    key = m[1].split('/').map(decodeURIComponent).join('/');
  } catch {
    return '';
  }
  return isMediaKey(key) ? key : '';
}

function baseType(raw) {
  return String(raw || '').split(';')[0].trim().toLowerCase();
}

export async function handleMediaUpload(request, env) {
  if (request.method !== 'PUT') throw new HttpError(405, 'method');
  const bucket = requireMedia(env);
  const kind = KINDS[new URL(request.url).searchParams.get('kind') || ''];
  if (!kind) throw new HttpError(400, 'bad_kind');
  const { uid } = await requireApproved(request, env);
  const type = baseType(request.headers.get('content-type'));
  const ext = kind.types[type];
  if (!ext) throw new HttpError(415, 'bad_type');
  const length = Number(request.headers.get('content-length'));
  if (!Number.isFinite(length) || length <= 0) throw new HttpError(411, 'length_required');
  if (length > kind.max) throw new HttpError(413, 'too_large');
  if (!request.body) throw new HttpError(400, 'empty');

  const key = `${kind.prefix}/${uid}/${crypto.randomUUID()}.${ext}`;
  await bucket.put(key, request.body, {
    httpMetadata: { contentType: type, cacheControl: 'public, max-age=31536000, immutable' },
    customMetadata: { uid },
  });
  if (kind.prefix === 'avatars') {
    // One avatar per person: drop the previous ones (the profile then points at the new URL).
    const old = await listKeys(bucket, `avatars/${uid}/`);
    const stale = old.filter((k) => k !== key);
    if (stale.length) await bucket.delete(stale);
  }
  return { key, url: mediaUrl(env, request, key), bytes: length, content_type: type };
}

/** Owner discards an upload that was never published (cancelled reel). */
export async function handleMediaDiscard(request, env) {
  if (request.method !== 'POST') throw new HttpError(405, 'method');
  const bucket = requireMedia(env);
  const { uid } = await requireCaller(request, env);
  const body = await request.json().catch(() => ({}));
  const key = String(body?.key || '');
  if (!isMediaKey(key) || key.split('/')[1] !== uid) throw new HttpError(400, 'bad_key');
  await bucket.delete(key);
  return { deleted: true };
}

export async function listKeys(bucket, prefix) {
  const keys = [];
  let cursor;
  for (let i = 0; i < 100; i++) {
    const page = await bucket.list({ prefix, cursor, limit: 1000 });
    keys.push(...(page.objects || []).map((o) => o.key));
    if (!page.truncated) break;
    cursor = page.cursor;
  }
  return keys;
}

/** Delete every object under the given prefixes plus explicit keys; returns the count. */
export async function deleteMedia(bucket, { prefixes = [], keys = [] } = {}) {
  const all = new Set(keys.filter(isMediaKey));
  for (const prefix of prefixes) for (const k of await listKeys(bucket, prefix)) all.add(k);
  const list = [...all];
  for (let i = 0; i < list.length; i += 1000) await bucket.delete(list.slice(i, i + 1000));
  return list.length;
}

function mediaHeaders(object) {
  const headers = new Headers();
  object.writeHttpMetadata?.(headers);
  if (!headers.get('content-type') && object.httpMetadata?.contentType) headers.set('content-type', object.httpMetadata.contentType);
  if (!headers.get('cache-control')) headers.set('cache-control', 'public, max-age=31536000, immutable');
  headers.set('etag', object.httpEtag || `"${object.etag || ''}"`);
  headers.set('accept-ranges', 'bytes');
  headers.set('access-control-allow-origin', '*');
  headers.set('x-content-type-options', 'nosniff');
  return headers;
}

/** GET/HEAD /media/<key> from R2, with Range and conditional requests. */
export async function serveMedia(request, env) {
  if (request.method !== 'GET' && request.method !== 'HEAD') return new Response('method', { status: 405 });
  if (!env?.MEDIA) return new Response('media not configured', { status: 503 });
  let key;
  try {
    key = new URL(request.url).pathname.replace(/^\/media\//, '').split('/').map(decodeURIComponent).join('/');
  } catch {
    return new Response('not found', { status: 404 });
  }
  if (!isMediaKey(key)) return new Response('not found', { status: 404 });

  if (request.method === 'HEAD') {
    const head = await env.MEDIA.head(key);
    if (!head) return new Response(null, { status: 404 });
    const headers = mediaHeaders(head);
    headers.set('content-length', String(head.size));
    return new Response(null, { status: 200, headers });
  }

  const object = await env.MEDIA.get(key, { range: request.headers, onlyIf: request.headers });
  if (!object) return new Response('not found', { status: 404 });
  const headers = mediaHeaders(object);
  if (!('body' in object) || !object.body) return new Response(null, { status: 304, headers });

  const range = object.range;
  if (range && request.headers.has('range')) {
    const size = object.size;
    const offset = 'suffix' in range ? Math.max(0, size - range.suffix) : range.offset ?? 0;
    const length = 'suffix' in range ? size - offset : range.length ?? size - offset;
    headers.set('content-range', `bytes ${offset}-${offset + length - 1}/${size}`);
    headers.set('content-length', String(length));
    return new Response(object.body, { status: 206, headers });
  }
  headers.set('content-length', String(object.size));
  return new Response(object.body, { status: 200, headers });
}
