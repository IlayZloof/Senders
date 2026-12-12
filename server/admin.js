/**
 * Admin actions that rules leave to the server (docs/native-apps.md "Admin"). Every route requires an
 * active admin (server/context.js requireAdmin) and writes an audit_log entry in the same commit.
 *
 *   POST /api/admin/users/status  { user_id, status: 'active'|'pending'|'disabled' }  approve / disable
 *   POST /api/admin/users/role    { user_id, admin: true|false }                        admin role
 *   POST /api/admin/users/delete  { user_id }                                           delete account
 *   POST /api/admin/spots/moderate { spot_id, action: 'approve'|'reject' }             spot moderation
 *
 * Guards ported from the Supabase triggers (prevent_invalid_admin_change, admin_delete_user):
 * no disabling or deleting yourself, never remove / disable / delete the last active admin.
 * Pushes (approved account, approved / rejected spot) go out after the commit, best effort.
 */
import { HttpError, readJson, requireDocId } from './http.js';
import { ADMIN_ROLES, auditWrite, requireAdmin, storedRole } from './context.js';
import { commitWrites, getDocument, lookupAuthUsers } from './firestore.js';
import { assertNotLastAdmin, deleteUserData } from './account.js';
import { NOTES, notifyUsers } from './push.js';

const STATUSES = ['active', 'pending', 'disabled'];

async function targetProfile(sa, userId) {
  const profile = await getDocument(sa, `profiles/${userId}`);
  if (!profile) throw new HttpError(404, 'user_not_found');
  return profile;
}

export async function handleUserStatus(request, env) {
  if (request.method !== 'POST') throw new HttpError(405, 'method');
  const { sa, uid } = await requireAdmin(request, env);
  const body = await readJson(request);
  const userId = requireDocId(body?.user_id);
  const status = String(body?.status || '');
  if (!STATUSES.includes(status)) throw new HttpError(400, 'bad_status');
  if (userId === uid && status !== 'active') throw new HttpError(409, 'cannot_disable_self');
  const profile = await targetProfile(sa, userId);
  if (profile.status === status) return { id: userId, status, changed: false };
  if (status !== 'active') await assertNotLastAdmin(sa, userId, profile);

  const action = status === 'disabled' ? 'USER_DISABLED' : status === 'pending' ? 'USER_PENDING' : 'USER_REACTIVATED';
  await commitWrites(sa, [
    { path: `profiles/${userId}`, data: { status }, merge: true },
    auditWrite(uid, action, userId, status),
  ]);
  if (status === 'active') await notifyUsers(env, sa, [userId], NOTES.accountApproved());
  return { id: userId, status, changed: true };
}

export async function handleUserRole(request, env) {
  if (request.method !== 'POST') throw new HttpError(405, 'method');
  const { sa, uid } = await requireAdmin(request, env);
  const body = await readJson(request);
  const userId = requireDocId(body?.user_id);
  const makeAdmin = body?.admin === true;
  const profile = await targetProfile(sa, userId);
  const current = await storedRole(sa, userId);
  if (!makeAdmin) await assertNotLastAdmin(sa, userId, profile);
  const role = makeAdmin ? (current === 'superadmin' ? 'superadmin' : 'admin') : 'user';
  await commitWrites(sa, [
    makeAdmin
      ? { path: `profiles/${userId}/private/authority`, data: { role }, merge: true }
      : { path: `profiles/${userId}/private/authority`, data: {}, deleteFields: ['role'], merge: true },
    { path: `profiles/${userId}`, data: { is_admin: makeAdmin }, merge: true },
    auditWrite(uid, 'USER_ROLE_CHANGED', userId, makeAdmin ? 'promoted to admin' : 'demoted to user'),
  ]);
  return { id: userId, is_admin: makeAdmin, role, changed: ADMIN_ROLES.includes(current) !== makeAdmin };
}

export async function handleUserDelete(request, env) {
  if (request.method !== 'POST') throw new HttpError(405, 'method');
  const { sa, uid } = await requireAdmin(request, env);
  const body = await readJson(request);
  const userId = requireDocId(body?.user_id);
  if (userId === uid) throw new HttpError(409, 'cannot_delete_self');
  const [profile, account, auth] = await Promise.all([
    getDocument(sa, `profiles/${userId}`),
    getDocument(sa, `accounts/${userId}`),
    lookupAuthUsers(sa, [userId]).catch(() => []),
  ]);
  if (!profile && !account && !auth.length) throw new HttpError(404, 'user_not_found');
  const label = account?.email || auth[0]?.email || profile?.display_name || userId;
  const result = await deleteUserData(sa, env, userId, { audit: { actorUid: uid, label } });
  return { id: userId, deleted: true, files: result.files };
}

export async function handleSpotModerate(request, env) {
  if (request.method !== 'POST') throw new HttpError(405, 'method');
  const { sa, uid } = await requireAdmin(request, env);
  const body = await readJson(request);
  const spotId = requireDocId(body?.spot_id);
  const action = String(body?.action || '');
  if (!['approve', 'reject'].includes(action)) throw new HttpError(400, 'bad_action');
  const spot = await getDocument(sa, `spots/${spotId}`);
  if (!spot) throw new HttpError(404, 'not_found');
  const status = action === 'approve' ? 'approved' : 'rejected';
  if (spot.status === status) return { ...spot, status, changed: false };
  await commitWrites(sa, [
    { path: `spots/${spotId}`, data: { status }, merge: true },
    auditWrite(uid, action === 'approve' ? 'SPOT_APPROVED' : 'SPOT_REJECTED', spot.created_by || null, spotId),
  ]);
  if (spot.created_by && spot.created_by !== uid) {
    await notifyUsers(env, sa, [spot.created_by], action === 'approve' ? NOTES.spotApproved(spot) : NOTES.spotRejected(spot));
  }
  return { ...spot, status, changed: true };
}
