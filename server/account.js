/**
 * Accounts (docs/native-apps.md "Account deletion", "Approval").
 *
 * POST /api/account/bootstrap  (Firebase ID token)
 *   After sign-in / sign-up. Makes sure profiles/{uid} + accounts/{uid} exist (a new profile is
 *   'pending'), marks a matching invitation used, and promotes OWNER_EMAILS accounts (verified email)
 *   to active superadmin; AUTO_APPROVE_EMAILS accounts (verified email) become active, not admin. Replaces the Supabase triggers handle_new_user / mark_invitation_used.
 *
 * POST /api/account/delete     (Firebase ID token)  { "confirm": "DELETE" }
 *   In-app account deletion (App Store 5.1.1(v), Play): R2 files, every Firestore document of the
 *   user (cascade like the Supabase delete_account_data(), migration 024), then the Auth user.
 *   Apple token revocation happens in the app right before (Firebase revokeAccessToken, like Freestyle).
 *
 * deleteUserData() is shared with the admin "delete user" action (server/admin.js).
 */
import { HttpError, readJson } from './http.js';
import { auditWrite, isAutoApproveToken, requireCaller, storedRole, ADMIN_ROLES } from './context.js';
import {
  commitInChunks,
  commitWrites,
  deleteAuthUser,
  getDocument,
  queryIn,
  runQuery,
} from './firestore.js';
import { deleteMedia, mediaKeyFromUrl } from './media.js';

function nameFromToken(token) {
  const name = String(token?.name || '').trim();
  if (name) return name.slice(0, 40);
  const local = String(token?.email || '').split('@')[0];
  return (local || 'משתמש').slice(0, 40);
}

export async function handleAccountBootstrap(request, env) {
  if (request.method !== 'POST') throw new HttpError(405, 'method');
  const { sa, uid, token, owner } = await requireCaller(request, env);
  const body = await readJson(request);
  const email = token.email ? String(token.email).toLowerCase() : null;
  const now = new Date();
  const writes = [];

  let profile = await getDocument(sa, `profiles/${uid}`);
  if (!profile) {
    const requested = String(body?.display_name || '').trim().slice(0, 40);
    profile = { id: uid, display_name: requested || nameFromToken(token), bio: '', avatar_url: '', status: 'pending', is_admin: false, created_at: now };
    writes.push({ path: `profiles/${uid}`, data: profile, exists: false });
  }
  const account = await getDocument(sa, `accounts/${uid}`);
  if (!account) writes.push({ path: `accounts/${uid}`, data: { email, created_at: now, last_login_at: now }, exists: false });

  if (owner && (profile.status !== 'active' || profile.is_admin !== true)) {
    const write = writes.find((w) => w.path === `profiles/${uid}`);
    if (write) Object.assign(write.data, { status: 'active', is_admin: true });
    else writes.push({ path: `profiles/${uid}`, data: { status: 'active', is_admin: true }, merge: true });
    profile = { ...profile, status: 'active', is_admin: true };
  }
  if (!owner && profile.status === 'pending' && isAutoApproveToken(token, env)) {
    const write = writes.find((w) => w.path === `profiles/${uid}`);
    if (write) write.data.status = 'active';
    else writes.push({ path: `profiles/${uid}`, data: { status: 'active' }, merge: true });
    profile = { ...profile, status: 'active' };
  }
  if (owner && (await storedRole(sa, uid)) !== 'superadmin') {
    writes.push({ path: `profiles/${uid}/private/authority`, data: { role: 'superadmin' }, merge: true });
  }

  if (email) {
    const invites = await runQuery(sa, 'invitations', { filters: [['email', '==', email]] });
    for (const inv of invites) {
      if (!inv.data.used_at) writes.push({ path: inv.path, data: { used_at: now }, merge: true });
    }
  }
  if (writes.length) {
    try {
      await commitWrites(sa, writes);
    } catch (err) {
      // Two bootstraps at once (two tabs): the other one created the documents first.
      if (!(err instanceof HttpError && err.code === 'conflict')) throw err;
    }
  }
  return { status: profile.status, is_admin: profile.is_admin === true };
}

/** Other active admins besides `uid` (profiles.is_admin mirrors the server-only authority role). */
async function otherActiveAdmins(sa, uid) {
  const rows = await runQuery(sa, 'profiles', { filters: [['is_admin', '==', true]] });
  return rows.filter((r) => r.id !== uid && r.data.status === 'active').length;
}

export async function assertNotLastAdmin(sa, uid, profile) {
  if (!profile) return;
  const role = await storedRole(sa, uid);
  const isAdmin = profile.is_admin === true || ADMIN_ROLES.includes(role);
  if (isAdmin && profile.status === 'active' && (await otherActiveAdmins(sa, uid)) === 0) {
    throw new HttpError(409, 'last_admin');
  }
}

/**
 * Remove everything of `uid`: R2 files, Firestore documents (deletes + "set null" like the Supabase
 * foreign keys), then the Auth user. Order: files and content first, profile and Auth user last, so a
 * failed run can simply be repeated. `audit` = { actorUid, label } when an admin deletes someone.
 */
export async function deleteUserData(sa, env, uid, { audit = null } = {}) {
  const profile = await getDocument(sa, `profiles/${uid}`);
  await assertNotLastAdmin(sa, uid, profile);

  const by = (collection, field = 'user_id') => runQuery(sa, collection, { filters: [[field, '==', uid]] });
  const videos = await by('jump_videos');
  const videoIds = videos.map((v) => v.id);

  // 1. Files in R2: the user's folders plus any key their reels point at.
  let files = 0;
  if (env?.MEDIA) {
    files = await deleteMedia(env.MEDIA, {
      prefixes: [`videos/${uid}/`, `avatars/${uid}/`],
      keys: [...videos.map((v) => mediaKeyFromUrl(v.data.video_url)), mediaKeyFromUrl(profile?.avatar_url)].filter(Boolean),
    });
  }

  // 2. Documents.
  const deletes = new Set();
  const add = (rows) => rows.forEach((r) => deletes.add(r.path));
  add(videos);
  for (const collection of ['jump_video_comments', 'jump_video_likes', 'jump_video_saves']) {
    add(await by(collection));
    add(await queryIn(sa, collection, 'video_id', videoIds));
  }
  for (const collection of ['experiences', 'jumps', 'spot_posts', 'meetups', 'push_tokens']) add(await by(collection));
  add(await by('reports', 'reporter_id'));
  add(await by('user_blocks', 'blocker_id'));
  add(await by('user_blocks', 'blocked_id'));

  const nullFields = new Map(); // path -> { field: null } (one write per document)
  const setNull = async (collection, field) => {
    for (const row of await by(collection, field)) {
      if (!deletes.has(row.path)) nullFields.set(row.path, { ...(nullFields.get(row.path) || {}), [field]: null });
    }
  };
  await setNull('spots', 'created_by');
  await setNull('admin_notifications', 'user_id');
  await setNull('invitations', 'invited_by');
  await setNull('reports', 'target_user_id');
  await setNull('reports', 'reviewed_by');
  await setNull('audit_log', 'target_user_id');
  await setNull('audit_log', 'admin_user_id');

  const nulls = [...nullFields].map(([path, data]) => ({ path, data, merge: true }));
  await commitInChunks(sa, [...[...deletes].map((path) => ({ path, delete: true })), ...nulls]);

  const last = [
    { path: `profiles/${uid}/private/authority`, delete: true },
    { path: `accounts/${uid}`, delete: true },
    { path: `profiles/${uid}`, delete: true },
  ];
  if (audit) last.push(auditWrite(audit.actorUid, 'USER_DELETED', null, `${audit.label} (${uid})`));
  await commitWrites(sa, last);

  // 3. The sign-in itself.
  const authDeleted = await deleteAuthUser(sa, uid);
  return { files, documents: deletes.size, auth: authDeleted };
}

export async function handleAccountDelete(request, env) {
  if (request.method !== 'POST') throw new HttpError(405, 'method');
  const { sa, uid } = await requireCaller(request, env);
  const body = await readJson(request);
  if (body?.confirm !== 'DELETE') throw new HttpError(400, 'confirm_required');
  const result = await deleteUserData(sa, env, uid);
  console.log(JSON.stringify({ event: 'account_deleted', user: uid, files: result.files, documents: result.documents }));
  return { deleted: true, files: result.files };
}
