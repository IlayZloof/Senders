/**
 * Push notifications (docs/native-apps.md "Push").
 *
 *   POST /api/push/register   (Firebase ID token)  { token, platform: 'ios'|'android', kind: 'apns'|'fcm', app_id }
 *        Stores the device in push_tokens/{sha256(token)} (Firestore, Worker-only writes). iOS APNs
 *        tokens are kept raw when direct APNs is configured (APNS_* secrets, server/apns.js), otherwise
 *        converted to FCM first (legacy IID batchImport).
 *   POST /api/push/send       (active admin token, or header x-push-secret)  { user_id | user_ids, title, body, url }
 *
 * Triggers (formerly Supabase Database Webhooks) are now direct calls from the Worker after the action:
 *   spot approved / rejected (server/admin.js)        -> the spot's creator
 *   account approved (status -> active, admin.js)     -> the user
 *   new reel comment (server/reels.js)                -> the reel's owner (not for own comments)
 *
 * Worker secrets: FIREBASE_SERVICE_ACCOUNT_JSON (also FCM), PUSH_WEBHOOK_SECRET (x-push-secret for
 * internal sends), optional APNS_KEY_ID / APNS_TEAM_ID / APNS_KEY_P8; var APNS_SANDBOX=true for Xcode
 * debug builds. Without FCM and APNs every send is skipped ({ skipped: 'push_not_configured' }).
 */
import { apnsConfig, isApnsToken, sendApns } from './apns.js';
import { importApnsToken, sendToToken } from './fcm.js';
import { HttpError, readJson } from './http.js';
import { requireAdmin, requireBackend, requireCaller } from './context.js';
import { commitWrites, deleteDocuments, queryIn } from './firestore.js';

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

export async function tokenDocId(token) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(token)));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Only in-app relative paths are allowed as notification targets. */
export function safeUrl(url) {
  const u = String(url || '').trim();
  if (!u || u.startsWith('//') || /^[a-z][a-z0-9+.-]*:/i.test(u) || u.includes('..')) return '';
  return u.startsWith('/') ? u : `/${u}`;
}

/** Send to every device of the given users; removes dead tokens. Never throws on delivery errors. */
export async function sendToUsers(env, sa, userIds, notification) {
  const ids = [...new Set((userIds || []).filter(Boolean).map(String))];
  if (!ids.length) return { sent: 0, failed: 0 };
  const apns = apnsConfig(env);
  if (!sa && !apns) return { sent: 0, failed: 0, skipped: 'push_not_configured' };
  const rows = await queryIn(sa, 'push_tokens', 'user_id', ids);
  let sent = 0;
  let failed = 0;
  const dead = [];
  for (const { path, data } of rows) {
    let result;
    if (data.platform === 'ios' && isApnsToken(data.token)) {
      const bundleId = APP_IDS.includes(data.app_id) ? data.app_id : APP_IDS[0];
      result = apns ? await sendApns(apns, { token: data.token, bundleId }, notification) : { ok: false, error: 'apns_not_configured' };
    } else {
      result = await sendToToken(sa, data.token, notification);
    }
    if (result.ok) sent += 1;
    else {
      failed += 1;
      if (result.unregistered) dead.push(path);
    }
  }
  if (dead.length) await deleteDocuments(sa, dead).catch(() => {});
  return { sent, failed, removed: dead.length };
}

/** Best-effort trigger after an action: a push problem never fails the action itself. */
export async function notifyUsers(env, sa, userIds, notification) {
  try {
    return await sendToUsers(env, sa, userIds, { ...notification, url: safeUrl(notification.url) });
  } catch (err) {
    console.error(JSON.stringify({ event: 'push_failed', message: String(err?.message || err) }));
    return { sent: 0, failed: 0, error: 'push_failed' };
  }
}

export async function handlePushRegister(request, env) {
  if (request.method !== 'POST') throw new HttpError(405, 'method');
  const { sa, uid } = await requireCaller(request, env);
  const body = await readJson(request);
  const platform = body?.platform;
  const kind = body?.kind;
  const appId = APP_IDS.includes(body?.app_id) ? body.app_id : null;
  let token = String(body?.token || '').trim();
  if (!['ios', 'android'].includes(platform) || !['apns', 'fcm'].includes(kind) || token.length < 20 || token.length > 4096) {
    throw new HttpError(400, 'bad_request');
  }
  if (kind === 'apns') {
    const apns = apnsConfig(env);
    if (!appId) throw new HttpError(400, 'bad_app_id');
    if (!/^[0-9a-fA-F]{32,200}$/.test(token)) throw new HttpError(400, 'bad_apns_token');
    if (apns) {
      token = token.toLowerCase(); // direct APNs (preferred when configured): keep the raw device token
    } else {
      try {
        token = await importApnsToken(sa, { apnsToken: token, bundleId: appId, sandbox: env?.APNS_SANDBOX === 'true' });
      } catch (err) {
        throw new HttpError(502, 'apns_import_failed', String(err?.message || err));
      }
    }
  }
  const now = new Date();
  // Upsert keyed by the token hash: a device that changes account moves to the new user.
  await commitWrites(sa, [{
    path: `push_tokens/${await tokenDocId(token)}`,
    data: { token, user_id: uid, platform, app_id: appId, updated_at: now, created_at: now },
  }]);
  return { registered: true, token };
}

export async function handlePushSend(request, env) {
  if (request.method !== 'POST') throw new HttpError(405, 'method');
  let sa;
  if (hasPushSecret(request, env)) ({ sa } = requireBackend(env));
  else ({ sa } = await requireAdmin(request, env));
  const body = await readJson(request);
  const userIds = Array.isArray(body?.user_ids) ? body.user_ids : [body?.user_id];
  if (!body?.title || !userIds.filter(Boolean).length) throw new HttpError(400, 'bad_request');
  return sendToUsers(env, sa, userIds.slice(0, 500), { title: body.title, body: body.body || '', url: safeUrl(body.url) });
}

// Notification texts (Hebrew first, English after, as before).
export const NOTES = {
  spotApproved: (spot) => ({ title: 'הספוט שלך אושר ✅', body: `"${spot.name || ''}" מופיע עכשיו במפה. Your spot was approved.`, url: `/spot.html?id=${encodeURIComponent(spot.id)}` }),
  spotRejected: (spot) => ({ title: 'הספוט שלך לא אושר', body: `"${spot.name || ''}" לא אושר לפרסום. Your spot was not approved.`, url: '/add-spot.html' }),
  accountApproved: () => ({ title: 'החשבון שלך אושר 🎉', body: 'אפשר להיכנס ל-Senders. Your account is approved, welcome!', url: '/index.html' }),
  newComment: (comment) => ({
    title: `תגובה חדשה מ-${String(comment.display_name || '').slice(0, 40) || 'מישהו'}`,
    body: String(comment.text || '').slice(0, 120),
    url: `/reels.html?v=${encodeURIComponent(comment.video_id)}`,
  }),
};
