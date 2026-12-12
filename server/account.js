/**
 * POST /api/account/delete — in-app account deletion (docs/native-apps.md "Account deletion").
 *
 *   Authorization: Bearer <Supabase access token of the account to delete>
 *   body: { "confirm": "DELETE" }
 *
 * 1. Verifies the token with Supabase Auth (the account can only delete itself).
 * 2. Deletes the user's files in the jump-videos bucket (folder <user id>/ plus any file their
 *    jump_videos rows point at) through the Storage API.
 * 3. Calls delete_account_data(target_id) (migration 024) with the service role: rows, profile and
 *    the auth user, in one transaction.
 * Files go first: if the database step fails the user can retry; nothing points at deleted files
 * any more once step 3 succeeds.
 *
 * Not done here (follow-up, docs): revoking the Sign in with Apple token (needs the Apple key and the
 * authorization code from sign-in; Supabase does not do it).
 */
import {
  HttpError,
  listObjects,
  removeObjects,
  requireSupabase,
  rest,
  rpc,
  storagePathFromUrl,
  verifyUser,
} from './supabase.js';

export const VIDEO_BUCKET = 'jump-videos';

export async function userStoragePaths(cfg, userId) {
  const inFolder = await listObjects(cfg, VIDEO_BUCKET, userId);
  const rows = await rest(cfg, `/rest/v1/jump_videos?select=video_url&user_id=eq.${encodeURIComponent(userId)}`).catch(() => []);
  const fromRows = (Array.isArray(rows) ? rows : [])
    .map((r) => storagePathFromUrl(r?.video_url, VIDEO_BUCKET))
    .filter(Boolean);
  return [...new Set([...inFolder, ...fromRows])];
}

export async function handleAccountDelete(request, env) {
  if (request.method !== 'POST') throw new HttpError(405, 'method');
  const cfg = requireSupabase(env);
  const user = await verifyUser(request, cfg);
  const body = await request.json().catch(() => ({}));
  if (body?.confirm !== 'DELETE') throw new HttpError(400, 'confirm_required');

  const paths = await userStoragePaths(cfg, user.id);
  const files = paths.length ? await removeObjects(cfg, VIDEO_BUCKET, paths) : 0;
  try {
    await rpc(cfg, 'delete_account_data', { target_id: user.id });
  } catch (err) {
    const text = JSON.stringify(err?.detail?.data || '');
    if (/last active admin/.test(text)) throw new HttpError(409, 'last_admin');
    throw err;
  }
  console.log(JSON.stringify({ event: 'account_deleted', user: user.id, files }));
  return { deleted: true, files };
}
