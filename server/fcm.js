/**
 * Firebase Cloud Messaging from the Worker (docs/native-apps.md "Push"), no SDK:
 *  - OAuth access token from the FIREBASE_SERVICE_ACCOUNT_JSON Worker secret (service account of
 *    the Firebase project of this environment; RS256 JWT signed with WebCrypto), cached per isolate;
 *  - FCM HTTP v1 send (projects/<project_id>/messages:send);
 *  - APNs -> FCM token import (Instance ID batchImport) for iOS devices: @capacitor/push-notifications
 *    gives the app an APNs token on iOS, and FCM delivers to iOS through the APNs key uploaded to
 *    the Firebase project.
 */

/**
 * One OAuth token for everything the Worker does with the service account: FCM, Firestore (datastore),
 * Firebase Auth admin (identitytoolkit: delete user, lookup) and cloud-platform.
 */
const SCOPES = [
  'https://www.googleapis.com/auth/firebase.messaging',
  'https://www.googleapis.com/auth/datastore',
  'https://www.googleapis.com/auth/identitytoolkit',
  'https://www.googleapis.com/auth/cloud-platform',
].join(' ');

export function parseServiceAccount(raw) {
  if (!String(raw || '').trim()) return null;
  try {
    const json = JSON.parse(raw);
    if (!json.client_email || !json.private_key || !json.project_id) return null;
    return json;
  } catch {
    return null;
  }
}

function b64url(bytes) {
  const bin = String.fromCharCode(...new Uint8Array(bytes));
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function pemToDer(pem) {
  const body = String(pem).replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');
  const bin = atob(body);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out.buffer;
}

async function signJwt(sa, now) {
  const enc = (obj) => b64url(new TextEncoder().encode(JSON.stringify(obj)));
  const header = enc({ alg: 'RS256', typ: 'JWT' });
  const claims = enc({
    iss: sa.client_email,
    sub: sa.client_email,
    scope: SCOPES,
    aud: 'https://oauth2.googleapis.com/token',
    iat: now,
    exp: now + 3600,
  });
  const key = await crypto.subtle.importKey('pkcs8', pemToDer(sa.private_key), { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(`${header}.${claims}`));
  return `${header}.${claims}.${b64url(sig)}`;
}

let cached = null; // { email, token, exp }

export function resetTokenCache() {
  cached = null;
}

export async function accessToken(sa) {
  const now = Math.floor(Date.now() / 1000);
  if (cached && cached.email === sa.client_email && cached.exp > now + 60) return cached.token;
  const body = new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: await signJwt(sa, now) });
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body,
  });
  if (!res.ok) throw new Error(`token_exchange_${res.status}`);
  const data = await res.json();
  cached = { email: sa.client_email, token: data.access_token, exp: now + Number(data.expires_in || 3600) };
  return data.access_token;
}

/** FCM v1 message for one device. `data` values must be strings. */
export function buildMessage(token, { title, body, url, data = {} }) {
  const strData = Object.fromEntries(Object.entries({ ...data, ...(url ? { url } : {}) }).map(([k, v]) => [k, String(v)]));
  return {
    message: {
      token,
      notification: { title: String(title || '').slice(0, 120), body: String(body || '').slice(0, 400) },
      data: strData,
      android: { priority: 'high', notification: { sound: 'default' } },
      apns: { payload: { aps: { sound: 'default' } } },
    },
  };
}

/**
 * Send one notification. Returns { ok: true } or { ok: false, unregistered, status, error }.
 * `unregistered` = FCM says the token is dead (delete it).
 */
export async function sendToToken(sa, token, notification) {
  const res = await fetch(`https://fcm.googleapis.com/v1/projects/${encodeURIComponent(sa.project_id)}/messages:send`, {
    method: 'POST',
    headers: { authorization: `Bearer ${await accessToken(sa)}`, 'content-type': 'application/json' },
    body: JSON.stringify(buildMessage(token, notification)),
  });
  if (res.ok) return { ok: true };
  const err = await res.json().catch(() => ({}));
  const code = err?.error?.details?.find?.((d) => d?.errorCode)?.errorCode || err?.error?.status || '';
  const unregistered = res.status === 404 || code === 'UNREGISTERED' || (res.status === 400 && /registration token/i.test(err?.error?.message || ''));
  return { ok: false, unregistered, status: res.status, error: code || `http_${res.status}` };
}

/**
 * iOS: APNs device token (hex) -> FCM registration token. `sandbox` = development APNs (Xcode debug
 * builds); TestFlight / App Store builds use production APNs.
 */
export async function importApnsToken(sa, { apnsToken, bundleId, sandbox = false }) {
  const res = await fetch('https://iid.googleapis.com/iid/v1:batchImport', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${await accessToken(sa)}`,
      access_token_auth: 'true',
      'content-type': 'application/json',
    },
    body: JSON.stringify({ application: bundleId, sandbox: Boolean(sandbox), apns_tokens: [apnsToken] }),
  });
  if (!res.ok) throw new Error(`apns_import_${res.status}`);
  const data = await res.json().catch(() => ({}));
  const result = data?.results?.[0];
  if (!result || result.status !== 'OK' || !result.registration_token) throw new Error(`apns_import_${result?.status || 'empty'}`);
  return result.registration_token;
}
