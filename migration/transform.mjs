/**
 * Pure Supabase -> Firebase transforms for migration/migrate.mjs (no I/O; unit-tested in
 * tests/migration.test.js). Field names stay snake_case, like the Supabase columns and js/store.js.
 *
 * Firestore layout (see firestore.rules and docs/native-apps.md "Data model"):
 *   profiles/{uid}                    public profile, no email; status pending|active|disabled
 *   profiles/{uid}/private/authority  { role: 'admin' | 'superadmin' } (server-only)
 *   accounts/{uid}                    { email, created_at, last_login_at } (owner + admins)
 *   spots, admin_notifications, experiences, jumps, invitations, audit_log, spot_posts, meetups,
 *   jump_videos, jump_video_comments, reports              doc id = the Supabase id
 *   jump_video_likes / jump_video_saves                    doc id = `${video_id}_${user_id}`
 *   user_blocks                                            doc id = `${blocker_id}_${blocked_id}`
 *   push_tokens                                            doc id = sha256(token) (hex)
 */

export const TIMESTAMP_FIELDS = new Set([
  'created_at', 'updated_at', 'jumped_at', 'meetup_at', 'used_at', 'reviewed_at', 'last_login_at',
]);

/** numeric / double columns: the pg driver returns numeric as strings; Firestore wants numbers. */
export const NUMBER_FIELDS = new Set(['lat', 'lng', 'height_min', 'height_max', 'height', 'rating']);

/** Supabase table -> { collection, id(row) }. Order = import order (profiles first). */
export const TABLES = [
  { table: 'profiles', collection: 'profiles' },
  { table: 'spots', collection: 'spots' },
  { table: 'admin_notifications', collection: 'admin_notifications' },
  { table: 'experiences', collection: 'experiences' },
  { table: 'jumps', collection: 'jumps' },
  { table: 'invitations', collection: 'invitations' },
  { table: 'audit_log', collection: 'audit_log' },
  { table: 'spot_posts', collection: 'spot_posts' },
  { table: 'meetups', collection: 'meetups' },
  { table: 'jump_videos', collection: 'jump_videos' },
  { table: 'jump_video_comments', collection: 'jump_video_comments' },
  { table: 'jump_video_likes', collection: 'jump_video_likes', id: (r) => `${r.video_id}_${r.user_id}` },
  { table: 'jump_video_saves', collection: 'jump_video_saves', id: (r) => `${r.video_id}_${r.user_id}` },
  { table: 'reports', collection: 'reports' },
  { table: 'user_blocks', collection: 'user_blocks', id: (r) => `${r.blocker_id}_${r.blocked_id}` },
  { table: 'push_tokens', collection: 'push_tokens', id: null /* async sha256, see migrate.mjs */ },
];

const DOC_ID_RE = /^[A-Za-z0-9_.:@+-]{1,700}$/;

export function safeDocId(id) {
  const s = String(id ?? '');
  if (!DOC_ID_RE.test(s) || s === '.' || s === '..' || /^__.*__$/.test(s)) {
    throw new Error(`unsafe_doc_id:${s.slice(0, 40)}`);
  }
  return s;
}

/** ISO / Postgres timestamp strings -> Date (Firestore timestampValue via server/firestore.js toValue). */
export function convertTimestamps(row) {
  const out = {};
  for (const [k, v] of Object.entries(row)) {
    if (TIMESTAMP_FIELDS.has(k) && typeof v === 'string' && v) {
      // Postgres text form "2025-03-01 10:00:00.123+00" -> ISO "2025-03-01T10:00:00.123+00:00".
      const iso = v.trim().replace(' ', 'T').replace(/([+-]\d{2})$/, '$1:00');
      const d = new Date(iso);
      out[k] = Number.isNaN(d.getTime()) ? v : d;
    } else if (NUMBER_FIELDS.has(k) && typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) {
      out[k] = Number(v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

/**
 * Supabase Storage public URL of the jump-videos bucket -> R2 key (videos/<uid>/<file>), or ''.
 *   https://<ref>.supabase.co/storage/v1/object/public/jump-videos/<uid>/<file>
 */
export function storagePathFromUrl(url, bucket = 'jump-videos') {
  const m = new RegExp(`/storage/v1/object/(?:public|sign|authenticated)/${bucket}/([^?#]+)`).exec(String(url || ''));
  if (!m) return '';
  try {
    return m[1].split('/').map(decodeURIComponent).join('/');
  } catch {
    return '';
  }
}

const KEY_PART = /^[A-Za-z0-9_-]{1,128}$/;
const FILE_PART = /^[A-Za-z0-9._-]{1,200}$/;

/** Storage object path -> R2 key under videos/ (same layout as the Worker: videos/<uid>/<file>). */
export function videoKeyFor(storagePath, userId) {
  const parts = String(storagePath || '').split('/').filter(Boolean);
  const file = (parts.at(-1) || '').replace(/[^A-Za-z0-9._-]/g, '_').slice(-200);
  const owner = KEY_PART.test(parts[0] || '') && parts.length >= 2 ? parts[0] : String(userId || '');
  if (!KEY_PART.test(owner) || !FILE_PART.test(file) || file.includes('..')) return '';
  return `videos/${owner}/${file}`;
}

export function mediaUrlFor(mediaBase, key) {
  return `${String(mediaBase).replace(/\/+$/, '')}/${key.split('/').map(encodeURIComponent).join('/')}`;
}

const DATA_URL_RE = /^data:(image\/(?:jpeg|png|webp|gif));base64,([A-Za-z0-9+/=\s]+)$/;
const EXT = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif' };

/** data:image/...;base64 avatar -> { type, ext, bytes } or null. */
export function parseImageDataUrl(value) {
  const m = DATA_URL_RE.exec(String(value || ''));
  if (!m) return null;
  return { type: m[1], ext: EXT[m[1]], bytes: Buffer.from(m[2].replace(/\s+/g, ''), 'base64') };
}

/** Deterministic avatar key (idempotent re-runs overwrite the same object). */
export function avatarKeyFor(userId, ext, hashHex) {
  return `avatars/${userId}/migrated-${String(hashHex).slice(0, 16)}.${ext}`;
}

/** profiles row -> { profile, account, authority }. Email moves to accounts/{uid}. */
export function splitProfile(row, { ownerEmails = [] } = {}) {
  const r = convertTimestamps(row);
  const email = String(r.email || '').toLowerCase();
  const owner = email && ownerEmails.includes(email);
  const isAdmin = r.is_admin === true || owner;
  const status = ['pending', 'active', 'disabled'].includes(r.status) ? r.status : 'active';
  const profile = {
    id: String(r.id),
    display_name: String(r.display_name || 'משתמש').slice(0, 40),
    bio: r.bio ?? '',
    avatar_url: r.avatar_url ?? '',
    status: owner ? 'active' : status,
    is_admin: isAdmin,
    created_at: r.created_at || new Date(0),
  };
  const account = {
    email,
    created_at: r.created_at || new Date(0),
    last_login_at: r.last_login_at || null,
  };
  const authority = isAdmin ? { role: owner ? 'superadmin' : 'admin' } : null;
  return { profile, account, authority };
}

/** Rows of one table -> [{ path, data }] (profiles handled by splitProfile). */
export function rowToDoc(spec, row) {
  const data = convertTimestamps(row);
  const id = safeDocId(spec.id ? spec.id(row) : row.id);
  if (spec.table === 'jump_video_likes' || spec.table === 'jump_video_saves') {
    return { path: `${spec.collection}/${id}`, data: { video_id: String(row.video_id), user_id: String(row.user_id), created_at: data.created_at || new Date(0) } };
  }
  if (spec.table === 'user_blocks') {
    return { path: `${spec.collection}/${id}`, data: { blocker_id: String(row.blocker_id), blocked_id: String(row.blocked_id), created_at: data.created_at || new Date(0) } };
  }
  if (spec.table === 'reports' && data.context && typeof data.context === 'object') {
    data.context = JSON.stringify(data.context).slice(0, 4000);
  }
  if (spec.table === 'spots' && !data.status) data.status = 'approved';
  return { path: `${spec.collection}/${id}`, data: { ...data, id } };
}

const PROVIDERS = { google: 'google.com', apple: 'apple.com' };

/**
 * auth.users (+ auth.identities) -> one record of `firebase auth:import --hash-algo=BCRYPT`.
 * localId keeps the Supabase UUID so every user_id / created_by reference stays valid.
 * passwordHash = base64 of the bcrypt string ($2a$10$...), as the Firebase CLI expects.
 */
export function authUserRecord(user, identities = []) {
  const rec = {
    localId: String(user.id),
    email: String(user.email || '').toLowerCase() || undefined,
    emailVerified: Boolean(user.email_confirmed_at || user.confirmed_at),
    createdAt: user.created_at ? String(new Date(user.created_at).getTime()) : undefined,
    lastSignedInAt: user.last_sign_in_at ? String(new Date(user.last_sign_in_at).getTime()) : undefined,
    disabled: Boolean(user.banned_until && new Date(user.banned_until) > new Date()),
  };
  const meta = user.raw_user_meta_data || user.user_metadata || {};
  const name = meta.full_name || meta.name || meta.display_name;
  if (name) rec.displayName = String(name).slice(0, 100);
  const hash = String(user.encrypted_password || '');
  if (/^\$2[aby]\$\d{2}\$/.test(hash)) rec.passwordHash = Buffer.from(hash, 'utf8').toString('base64');

  const infos = [];
  for (const ident of identities) {
    const providerId = PROVIDERS[ident.provider];
    if (!providerId) continue;
    const data = ident.identity_data || {};
    const rawId = String(ident.provider_id || data.sub || '');
    if (!rawId) continue;
    const info = { providerId, rawId };
    if (data.email) info.email = String(data.email).toLowerCase();
    if (data.full_name || data.name) info.displayName = String(data.full_name || data.name).slice(0, 100);
    if (data.avatar_url || data.picture) info.photoUrl = String(data.avatar_url || data.picture);
    infos.push(info);
  }
  if (infos.length) rec.providerUserInfo = infos;
  return JSON.parse(JSON.stringify(rec));
}

export function groupIdentities(identities) {
  const byUser = new Map();
  for (const ident of identities || []) {
    const list = byUser.get(String(ident.user_id)) || [];
    list.push(ident);
    byUser.set(String(ident.user_id), list);
  }
  return byUser;
}
