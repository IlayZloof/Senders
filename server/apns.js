/**
 * Direct APNs sending for iOS (docs/native-apps.md "Push", fallback path).
 *
 * Used instead of the APNs -> FCM conversion (Instance ID batchImport, a legacy Google endpoint that may
 * stop working) when ALL of these Worker secrets are set:
 *   APNS_KEY_ID   Key ID of the APNs auth key (.p8) in Apple Developer > Keys
 *   APNS_TEAM_ID  Apple team id (6JUBUYK73K)
 *   APNS_KEY_P8   the .p8 contents (PEM text, or base64 of the .p8 file like ASC_KEY_CONTENT)
 * Optional var APNS_SANDBOX=true for Xcode debug builds (TestFlight / App Store = production APNs).
 *
 * Auth = provider token: an ES256 JWT { iss: team id, iat } with kid = key id, signed with WebCrypto and
 * reused for 40 minutes (Apple: refresh between 20 and 60 minutes).
 * NOTE: APNs only speaks HTTP/2. Whether a Worker subrequest negotiates HTTP/2 with api.push.apple.com
 * must be confirmed on a real device before relying on this path (docs/native-apps.md "Push").
 */

const JWT_TTL_MS = 40 * 60 * 1000;
let cached = null; // { keyId, jwt, exp }

export function resetApnsCache() {
  cached = null;
}

/** { keyId, teamId, pem, sandbox } when direct APNs is configured, else null. */
export function apnsConfig(env) {
  const keyId = String(env?.APNS_KEY_ID || '').trim();
  const teamId = String(env?.APNS_TEAM_ID || '').trim();
  const pem = p8ToPem(env?.APNS_KEY_P8);
  if (!keyId || !teamId || !pem) return null;
  return { keyId, teamId, pem, sandbox: env?.APNS_SANDBOX === 'true' };
}

function p8ToPem(raw) {
  const v = String(raw || '').trim();
  if (!v) return '';
  if (v.includes('BEGIN PRIVATE KEY')) return v;
  try {
    const decoded = atob(v.replace(/\s+/g, ''));
    if (decoded.includes('BEGIN PRIVATE KEY')) return decoded;
  } catch {
    return '';
  }
  return `-----BEGIN PRIVATE KEY-----\n${v}\n-----END PRIVATE KEY-----`; // bare base64 DER body
}

/** A raw APNs device token (hex), as stored when direct APNs is on. FCM tokens are never pure hex. */
export function isApnsToken(token) {
  return /^[0-9a-f]{32,200}$/i.test(String(token || ''));
}

function b64url(bytes) {
  const bin = String.fromCharCode(...new Uint8Array(bytes));
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function pemToDer(pem) {
  const bin = atob(String(pem).replace(/-----[^-]+-----/g, '').replace(/\s+/g, ''));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out.buffer;
}

export async function apnsJwt(cfg, now = Date.now()) {
  if (cached && cached.keyId === cfg.keyId && cached.exp > now) return cached.jwt;
  const enc = (obj) => b64url(new TextEncoder().encode(JSON.stringify(obj)));
  const input = `${enc({ alg: 'ES256', kid: cfg.keyId })}.${enc({ iss: cfg.teamId, iat: Math.floor(now / 1000) })}`;
  const key = await crypto.subtle.importKey('pkcs8', pemToDer(cfg.pem), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  // WebCrypto returns the raw r||s signature (IEEE P1363), which is exactly what JWS ES256 expects.
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, new TextEncoder().encode(input));
  const jwt = `${input}.${b64url(sig)}`;
  cached = { keyId: cfg.keyId, jwt, exp: now + JWT_TTL_MS };
  return jwt;
}

export function buildApnsPayload({ title, body, url }) {
  return { aps: { alert: { title: String(title || ''), body: String(body || '') }, sound: 'default' }, url: String(url || '') };
}

/**
 * Send one notification to a raw APNs token. Returns { ok: true } or
 * { ok: false, unregistered, status, error } (same shape as fcm.sendToToken).
 */
export async function sendApns(cfg, { token, bundleId }, notification) {
  const host = cfg.sandbox ? 'api.sandbox.push.apple.com' : 'api.push.apple.com';
  const res = await fetch(`https://${host}/3/device/${encodeURIComponent(token)}`, {
    method: 'POST',
    headers: {
      authorization: `bearer ${await apnsJwt(cfg)}`,
      'apns-topic': bundleId,
      'apns-push-type': 'alert',
      'apns-priority': '10',
      'content-type': 'application/json',
    },
    body: JSON.stringify(buildApnsPayload(notification)),
  });
  if (res.ok) return { ok: true };
  const err = await res.json().catch(() => ({}));
  const reason = String(err?.reason || `http_${res.status}`);
  const unregistered = res.status === 410 || reason === 'BadDeviceToken' || reason === 'Unregistered';
  if (res.status === 403) resetApnsCache(); // ExpiredProviderToken / InvalidProviderToken: re-sign next time
  return { ok: false, unregistered, status: res.status, error: reason };
}
