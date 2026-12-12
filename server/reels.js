/**
 * Reels writes that rules can't do safely (docs/native-apps.md "Reels"):
 *
 *   POST /api/reels/publish  { key, spot_id, spot_name, caption }   (approved account)
 *        The R2 object must exist under videos/<caller uid>/ (uploaded by PUT /api/media/upload);
 *        writes jump_videos/{id} with the server time. Replaces the Supabase RPC publish_jump_video.
 *   POST /api/reels/delete   { id }                                  (owner or admin)
 *        Deletes the reel, its comments / likes / saves and the R2 file.
 *   POST /api/reels/comment  { video_id, text }                      (approved account)
 *        Adds the comment and pushes the reel's owner (the old jump_video_comments INSERT webhook).
 */
import { HttpError, readJson, requireDocId } from './http.js';
import { ADMIN_ROLES, requireApproved, storedRole } from './context.js';
import { commitInChunks, commitWrites, getDocument, runQuery } from './firestore.js';
import { isMediaKey, mediaKeyFromUrl, mediaUrl, requireMedia } from './media.js';
import { NOTES, notifyUsers } from './push.js';

const clip = (v, max) => String(v ?? '').trim().slice(0, max);

export async function handleReelPublish(request, env) {
  if (request.method !== 'POST') throw new HttpError(405, 'method');
  const bucket = requireMedia(env);
  const { sa, uid, profile, token } = await requireApproved(request, env);
  const body = await readJson(request);
  const key = String(body?.key || '');
  if (!isMediaKey(key) || !key.startsWith(`videos/${uid}/`)) throw new HttpError(400, 'bad_key');
  const spotName = clip(body?.spot_name, 120);
  const spotId = clip(body?.spot_id, 200) || (spotName ? `custom:${spotName}` : '');
  if (!spotId) throw new HttpError(400, 'spot_required');
  const head = await bucket.head(key);
  if (!head) throw new HttpError(404, 'upload_missing');

  const id = crypto.randomUUID();
  const row = {
    id,
    user_id: uid,
    display_name: clip(profile?.display_name, 40) || clip(token.name, 40) || 'משתמש',
    spot_id: spotId,
    spot_name: spotName || 'ספוט',
    caption: clip(body?.caption, 200),
    video_url: mediaUrl(env, request, key),
    created_at: new Date(),
  };
  await commitWrites(sa, [{ path: `jump_videos/${id}`, data: row, exists: false }]);
  return { ...row, created_at: row.created_at.toISOString() };
}

async function canManage(sa, uid, owner, video) {
  if (video.user_id === uid) return true;
  if (owner) return true;
  const profile = await getDocument(sa, `profiles/${uid}`);
  return profile?.status === 'active' && ADMIN_ROLES.includes(await storedRole(sa, uid));
}

export async function handleReelDelete(request, env) {
  if (request.method !== 'POST') throw new HttpError(405, 'method');
  const { sa, uid, owner } = await requireApproved(request, env);
  const body = await readJson(request);
  const id = requireDocId(body?.id);
  const video = await getDocument(sa, `jump_videos/${id}`);
  if (!video) throw new HttpError(404, 'not_found');
  if (!(await canManage(sa, uid, owner, video))) throw new HttpError(403, 'forbidden');

  const related = [];
  for (const collection of ['jump_video_comments', 'jump_video_likes', 'jump_video_saves']) {
    related.push(...(await runQuery(sa, collection, { filters: [['video_id', '==', id]] })).map((r) => r.path));
  }
  await commitInChunks(sa, [...related, `jump_videos/${id}`].map((path) => ({ path, delete: true })));
  const key = mediaKeyFromUrl(video.video_url);
  if (key && env?.MEDIA) await env.MEDIA.delete(key).catch(() => {});
  return { id, deleted: true };
}

export async function handleReelComment(request, env) {
  if (request.method !== 'POST') throw new HttpError(405, 'method');
  const { sa, uid, profile, token } = await requireApproved(request, env);
  const body = await readJson(request);
  const videoId = requireDocId(body?.video_id);
  const text = clip(body?.text, 1000);
  if (!text) throw new HttpError(400, 'empty');
  const video = await getDocument(sa, `jump_videos/${videoId}`);
  if (!video) throw new HttpError(404, 'not_found');

  const id = crypto.randomUUID();
  const row = {
    id,
    video_id: videoId,
    user_id: uid,
    display_name: clip(profile?.display_name, 40) || clip(token.name, 40) || 'משתמש',
    text,
    created_at: new Date(),
  };
  await commitWrites(sa, [{ path: `jump_video_comments/${id}`, data: row, exists: false }]);
  if (video.user_id && video.user_id !== uid) {
    await notifyUsers(env, sa, [video.user_id], NOTES.newComment(row));
  }
  return { ...row, created_at: row.created_at.toISOString() };
}
