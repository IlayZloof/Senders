/**
 * Push notification endpoints (docs/native-apps.md "Push").
 *
 *   POST /api/push/register   (user token)   { token, platform: 'ios'|'android', kind: 'apns'|'fcm', app_id }
 *        Stores the device token in push_tokens. iOS APNs tokens: stored raw when direct APNs is configured
 *        (APNS_* secrets, server/apns.js), otherwise converted to FCM first (legacy IID batchImport).
 *   POST /api/push/send       (active admin token, or header x-push-secret)  { user_id | user_ids, title, body, url }
 *        Manual / internal send.
 *   POST /api/push/webhook    (header x-push-secret = PUSH_WEBHOOK_SECRET)  Supabase Database Webhook payload
 *        Triggers: spots UPDATE (pending -> approved / rejected) -> the spot's creator;
 *                  profiles UPDATE (status -> active) -> the approved user;
 *                  jump_video_comments INSERT -> the video's owner (not for own comments).
 *
 * Worker secrets: FIREBASE_SERVICE_ACCOUNT_JSON, PUSH_WEBHOOK_SECRET, SUPABASE_URL,
 * SUPABASE_SERVICE_ROLE_KEY; optional APNS_KEY_ID / APNS_TEAM_ID / APNS_KEY_P8 (direct APNs for iOS).
 * Optional var APNS_SANDBOX=true for Xcode debug builds (TestFlight and the App Store use production
 * APNs). Without any push secret every send is skipped ({ sent: 0, skipped: 'push_not_configured' }),
 * so the triggers can be wired before Firebase exists.
 */
import { apnsConfig, isApnsToken, sendApns } from './apns.js';
import { importApnsToken, parseServiceAccount, sendToToken } from './fcm.js';
import { HttpError, getProfile, isActiveAdmin, requireSupabase, rest, verifyUser } from './supabase.js';

export const APP_IDS = ['co.aviz.senders', 'co.aviz.senders.dev'];

function timingSafeEqual(a, b) {
  const x = String(a || '');
  const y = String(b || '');
  if (!x || !y || x.length !== y.length) return false;
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x.charCodeAt(i) ^ y.charCodeAt(i);
  return diff === 0;
}

export function hasPushSecret(request, env) {
  return timingSafeEqual(request.headers.get('x-push-secret'), env?.PUSH_WEBHOOK_SECRET);
}

function serviceAccount(env) {
  const sa = parseServiceAccount(env?.FIREBASE_SERVICE_ACCOUNT_JSON);
  // wrangler.jsonc var (senders-aviz): the FCM project to send through.
  if (sa && env?.FIREBASE_PROJECT_ID) sa.project_id = String(env.FIREBASE_PROJECT_ID);
  return sa;
}

/** Send to every device of the given users; removes dead tokens. */
export async function sendToUsers(env, cfg, userIds, notification) {
  const ids = [...new Set((userIds || []).filter(Boolean).map(String))];
  if (!ids.length) return { sent: 0, failed: 0 };
  const sa = serviceAccount(env);
  const apns = apnsConfig(env);
  if (!sa && !apns) return { sent: 0, failed: 0, skipped: 'push_not_configured' };
  const list = ids.map((id) => `"${id.replace(/"/g, '')}"`).join(',');
  const rows = await rest(cfg, `/rest/v1/push_tokens?select=token,user_id,platform,app_id&user_id=in.(${encodeURIComponent(list)})`);
  let sent = 0;
  let failed = 0;
  const dead = [];
  for (const row of rows || []) {
    let result;
    if (row.platform === 'ios' && isApnsToken(row.token)) {
      // Raw APNs token (direct APNs path); unknown app id -> prod bundle.
      const bundleId = APP_IDS.includes(row.app_id) ? row.app_id : APP_IDS[0];
      result = apns ? await sendApns(apns, { token: row.token, bundleId }, notification) : { ok: false, error: 'apns_not_configured' };
    } else {
      result = sa ? await sendToToken(sa, row.token, notification) : { ok: false, error: 'fcm_not_configured' };
    }
    if (result.ok) sent += 1;
    else {
      failed += 1;
      if (result.unregistered) dead.push(row.token);
    }
  }
  for (const token of dead) {
    await rest(cfg, `/rest/v1/push_tokens?token=eq.${encodeURIComponent(token)}`, { method: 'DELETE' }).catch(() => {});
  }
  return { sent, failed, removed: dead.length };
}

export async function handlePushRegister(request, env) {
  if (request.method !== 'POST') throw new HttpError(405, 'method');
  const cfg = requireSupabase(env);
  const user = await verifyUser(request, cfg);
  const body = await request.json().catch(() => ({}));
  const platform = body?.platform;
  const kind = body?.kind;
  const appId = APP_IDS.includes(body?.app_id) ? body.app_id : null;
  let token = String(body?.token || '').trim();
  if (!['ios', 'android'].includes(platform) || !['apns', 'fcm'].includes(kind) || token.length < 20 || token.length > 4096) {
    throw new HttpError(400, 'bad_request');
  }
  if (kind === 'apns') {
    const sa = serviceAccount(env);
    const apns = apnsConfig(env);
    if (!sa && !apns) throw new HttpError(503, 'push_not_configured');
    if (!appId) throw new HttpError(400, 'bad_app_id');
    if (!/^[0-9a-fA-F]{32,200}$/.test(token)) throw new HttpError(400, 'bad_apns_token');
    if (apns) {
      // Direct APNs (preferred when configured): keep the raw device token.
      token = token.toLowerCase();
    } else {
      try {
        token = await importApnsToken(sa, { apnsToken: token, bundleId: appId, sandbox: env?.APNS_SANDBOX === 'true' });
      } catch (err) {
        throw new HttpError(502, 'apns_import_failed', String(err?.message || err));
      }
    }
  }
  await rest(cfg, '/rest/v1/push_tokens?on_conflict=token', {
    method: 'POST',
    prefer: 'resolution=merge-duplicates,return=minimal',
    body: { token, user_id: user.id, platform, app_id: appId, updated_at: new Date().toISOString() },
  });
  return { registered: true, token };
}

export async function handlePushSend(request, env) {
  if (request.method !== 'POST') throw new HttpError(405, 'method');
  const cfg = requireSupabase(env);
  if (!hasPushSecret(request, env)) {
    const user = await verifyUser(request, cfg);
    if (!isActiveAdmin(await getProfile(cfg, user.id))) throw new HttpError(403, 'forbidden');
  }
  const body = await request.json().catch(() => ({}));
  const userIds = Array.isArray(body?.user_ids) ? body.user_ids : [body?.user_id];
  if (!body?.title || !userIds.filter(Boolean).length) throw new HttpError(400, 'bad_request');
  return sendToUsers(env, cfg, userIds.slice(0, 500), { title: body.title, body: body.body || '', url: safeUrl(body.url) });
}

/** Only in-app relative paths are allowed as notification targets. */
export function safeUrl(url) {
  const u = String(url || '').trim();
  if (!u || u.startsWith('//') || /^[a-z][a-z0-9+.-]*:/i.test(u) || u.includes('..')) return '';
  return u.startsWith('/') ? u : `/${u}`;
}

/** Notification (or null) for a Supabase Database Webhook payload. */
export async function notificationForEvent(cfg, payload) {
  const { type, table, record, old_record: old } = payload || {};
  if (!record) return null;
  if (table === 'spots' && type === 'UPDATE' && old?.status !== record.status && record.created_by) {
    if (record.status === 'approved') {
      return { userIds: [record.created_by], title: 'הספוט שלך אושר ✅', body: `"${record.name || ''}" מופיע עכשיו במפה. Your spot was approved.`, url: `/spot.html?id=${encodeURIComponent(record.id)}` };
    }
    if (record.status === 'rejected') {
      return { userIds: [record.created_by], title: 'הספוט שלך לא אושר', body: `"${record.name || ''}" לא אושר לפרסום. Your spot was not approved.`, url: '/add-spot.html' };
    }
    return null;
  }
  if (table === 'profiles' && type === 'UPDATE' && record.status === 'active' && old?.status && old.status !== 'active') {
    return { userIds: [record.id], title: 'החשבון שלך אושר 🎉', body: 'אפשר להיכנס ל-Senders. Your account is approved, welcome!', url: '/index.html' };
  }
  if (table === 'jump_video_comments' && type === 'INSERT' && record.video_id) {
    const rows = await rest(cfg, `/rest/v1/jump_videos?select=user_id&id=eq.${encodeURIComponent(record.video_id)}`);
    const owner = rows?.[0]?.user_id;
    if (!owner || owner === record.user_id) return null;
    const who = String(record.display_name || '').slice(0, 40) || 'מישהו';
    const text = String(record.text || '').slice(0, 120);
    return { userIds: [owner], title: `תגובה חדשה מ-${who}`, body: text, url: `/reels.html?v=${encodeURIComponent(record.video_id)}` };
  }
  return null;
}

export async function handlePushWebhook(request, env) {
  if (request.method !== 'POST') throw new HttpError(405, 'method');
  if (!env?.PUSH_WEBHOOK_SECRET) throw new HttpError(503, 'not_configured');
  if (!hasPushSecret(request, env)) throw new HttpError(401, 'unauthenticated');
  const cfg = requireSupabase(env);
  const payload = await request.json().catch(() => null);
  const note = await notificationForEvent(cfg, payload);
  if (!note) return { sent: 0, ignored: true };
  return sendToUsers(env, cfg, note.userIds, { title: note.title, body: note.body, url: note.url });
}
