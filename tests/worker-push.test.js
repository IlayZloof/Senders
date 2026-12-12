import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import worker from '../worker.js';
import { resetTokenCache, buildMessage } from '../server/fcm.js';
import { safeUrl, tokenDocId } from '../server/push.js';
import { PROJECT, fakeGoogle, idToken, testKeys } from './helpers/fake-google.js';
import { resetApnsCache, isApnsToken } from '../server/apns.js';
import { safeTarget, appIdForEnv, pushEnabled } from '../js/native/push.js';

const USER = '22222222-2222-2222-2222-222222222222';
const OWNER = '33333333-3333-3333-3333-333333333333';
let SA_JSON = '';
let APNS_P8_B64 = '';
let APNS_PUBLIC = null;

beforeAll(async () => {
  const pair = await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign', 'verify'],
  );
  const der = Buffer.from(await crypto.subtle.exportKey('pkcs8', pair.privateKey)).toString('base64');
  const pem = `-----BEGIN PRIVATE KEY-----\n${der.match(/.{1,64}/g).join('\n')}\n-----END PRIVATE KEY-----\n`;
  const ec = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const ecDer = Buffer.from(await crypto.subtle.exportKey('pkcs8', ec.privateKey)).toString('base64');
  // Same shape as the ASC_KEY_CONTENT convention: base64 of the .p8 PEM file.
  APNS_P8_B64 = Buffer.from(`-----BEGIN PRIVATE KEY-----\n${ecDer.match(/.{1,64}/g).join('\n')}\n-----END PRIVATE KEY-----\n`).toString('base64');
  APNS_PUBLIC = ec.publicKey;
  void pem;
  SA_JSON = (await testKeys()).saJson;
});

function env(extra = {}) {
  return {
    FIREBASE_SERVICE_ACCOUNT_JSON: SA_JSON,
    FIREBASE_PROJECT_ID: PROJECT,
    PUSH_WEBHOOK_SECRET: 'hook-secret-123',
    ASSETS: { fetch: () => new Response('asset') },
    ...extra,
  };
}

function post(path, body, headers = {}) {
  return new Request(`https://senders.example${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'capacitor://localhost', ...headers },
    body: JSON.stringify(body),
  });
}

const tokenDocs = (tokens) => Object.fromEntries(tokens.map((t, i) => [`push_tokens/h${i}`, { platform: 'android', app_id: 'co.aviz.senders', ...t }]));

function backend({ tokens = [{ token: 'fcm-token-aaaaaaaaaaaaaaaaaaaa', user_id: OWNER }], deadTokens = [], admin = false, deadApns = [] } = {}) {
  return fakeGoogle({
    docs: {
      [`profiles/${USER}`]: { id: USER, status: 'active', is_admin: admin },
      ...(admin ? { [`profiles/${USER}/private/authority`]: { role: 'admin' } } : {}),
      ...tokenDocs(tokens),
    },
    deadFcm: deadTokens,
    deadApns,
  });
}

async function send(g, path, body, headers, e = env()) {
  vi.stubGlobal('fetch', g.fetchMock);
  return worker.fetch(post(path, body, headers), e);
}

const auth = async () => ({ authorization: `Bearer ${await idToken(USER)}` });
const secret = { 'x-push-secret': 'hook-secret-123' };
const note = { user_id: OWNER, title: 'T', body: 'B', url: '/reels.html?v=v1' };

afterEach(() => {
  vi.unstubAllGlobals();
  resetTokenCache();
  resetApnsCache();
});

describe('push register', () => {
  it('stores an Android FCM token for the token owner (doc id = sha256 of the token)', async () => {
    const g = backend();
    const res = await send(g, '/api/push/register', { token: 'f'.repeat(40), platform: 'android', kind: 'fcm', app_id: 'co.aviz.senders.dev' }, await auth());
    expect(res.status).toBe(200);
    expect(g.read(`push_tokens/${await tokenDocId('f'.repeat(40))}`)).toMatchObject({ token: 'f'.repeat(40), user_id: USER, platform: 'android', app_id: 'co.aviz.senders.dev' });
  });

  it('converts an iOS APNs token to an FCM token first', async () => {
    const g = backend();
    const apns = 'ab'.repeat(32);
    const res = await send(g, '/api/push/register', { token: apns, platform: 'ios', kind: 'apns', app_id: 'co.aviz.senders' }, await auth());
    expect(res.status).toBe(200);
    const iid = g.calls.find((c) => c.url.includes('batchImport'));
    expect(iid.body).toEqual({ application: 'co.aviz.senders', sandbox: false, apns_tokens: [apns] });
    expect(iid.headers.access_token_auth).toBe('true');
    expect(g.read(`push_tokens/${await tokenDocId('fcm-from-apns-bbbbbbbbbbbbbbbb')}`).token).toBe('fcm-from-apns-bbbbbbbbbbbbbbbb');
    // the OAuth assertion is a signed RS256 JWT for the service account, with FCM + Firestore scopes
    const tokenCall = g.calls.find((c) => c.url.startsWith('https://oauth2.googleapis.com/token'));
    const assertion = new URLSearchParams(String(tokenCall.body)).get('assertion');
    const claims = JSON.parse(Buffer.from(assertion.split('.')[1], 'base64url').toString());
    expect(claims.iss).toBe(`worker@${PROJECT}.iam.gserviceaccount.com`);
    expect(claims.scope).toContain('firebase.messaging');
    expect(claims.scope).toContain('datastore');
  });

  it('rejects bad input, no token, and a Worker without the service account', async () => {
    const g = backend();
    expect((await send(g, '/api/push/register', { token: 'x', platform: 'android', kind: 'fcm' }, await auth())).status).toBe(400);
    expect((await send(g, '/api/push/register', { token: 'f'.repeat(40), platform: 'android', kind: 'fcm' }, {})).status).toBe(401);
    const noFirebase = await send(g, '/api/push/register', { token: 'ab'.repeat(32), platform: 'ios', kind: 'apns', app_id: 'co.aviz.senders' }, await auth(), env({ FIREBASE_SERVICE_ACCOUNT_JSON: '' }));
    expect(noFirebase.status).toBe(503);
  });
});

describe('push send (internal secret)', () => {
  it('requires the shared secret or an admin', async () => {
    const g = backend();
    expect((await send(g, '/api/push/send', note, { 'x-push-secret': 'wrong-secret-xxx' })).status).toBe(401);
  });

  it('sends to the user, dead tokens removed', async () => {
    const g = backend({ tokens: [{ token: 'live-token-aaaaaaaaaaaaaaaa', user_id: OWNER }, { token: 'dead-token-aaaaaaaaaaaaaaaa', user_id: OWNER }], deadTokens: ['dead-token-aaaaaaaaaaaaaaaa'] });
    const res = await send(g, '/api/push/send', note, secret);
    expect(await res.json()).toEqual({ sent: 1, failed: 1, removed: 1 });
    const sent = g.calls.find((c) => c.url.includes('messages:send'));
    expect(sent.url).toBe(`https://fcm.googleapis.com/v1/projects/${PROJECT}/messages:send`);
    expect(sent.body.message.data.url).toBe('/reels.html?v=v1');
    expect(g.paths().filter((p) => p.startsWith('push_tokens/'))).toHaveLength(1);
  });

  it('nobody to notify -> nothing sent', async () => {
    const g = backend({ tokens: [] });
    expect(await (await send(g, '/api/push/send', note, secret)).json()).toEqual({ sent: 0, failed: 0, removed: 0 });
  });
});

describe('direct APNs (APNS_* secrets set)', () => {
  const apnsEnv = (extra = {}) => env({ APNS_KEY_ID: 'KEY1234567', APNS_TEAM_ID: '6JUBUYK73K', APNS_KEY_P8: APNS_P8_B64, ...extra });
  const IOS = 'cd'.repeat(32);

  it('register keeps the raw iOS token (no IID import)', async () => {
    const g = backend();
    const res = await send(g, '/api/push/register', { token: IOS.toUpperCase(), platform: 'ios', kind: 'apns', app_id: 'co.aviz.senders.dev' }, await auth(), apnsEnv());
    expect(res.status).toBe(200);
    expect(g.calls.some((c) => c.url.includes('batchImport'))).toBe(false);
    expect(g.read(`push_tokens/${await tokenDocId(IOS)}`)).toMatchObject({ token: IOS, platform: 'ios', app_id: 'co.aviz.senders.dev' });
  });

  it('sends iOS rows via APNs with an ES256 provider token, Android via FCM, removes 410 tokens', async () => {
    const dead = 'ee'.repeat(32);
    const tokens = [
      { token: IOS, user_id: OWNER, platform: 'ios', app_id: 'co.aviz.senders.dev' },
      { token: dead, user_id: OWNER, platform: 'ios', app_id: 'co.aviz.senders' },
      { token: 'fcm-token-aaaaaaaaaaaaaaaaaaaa', user_id: OWNER, platform: 'android', app_id: 'co.aviz.senders' },
    ];
    const g = backend({ tokens, deadApns: [dead] });
    const res = await send(g, '/api/push/send', { ...note, title: 'תגובה חדשה מ-Dana', body: 'wow' }, secret, apnsEnv());
    expect(await res.json()).toEqual({ sent: 2, failed: 1, removed: 1 });
    const apnsCalls = g.calls.filter((c) => c.url.includes('push.apple.com'));
    expect(apnsCalls).toHaveLength(2);
    const live = apnsCalls.find((c) => c.url.endsWith(IOS));
    expect(live.headers['apns-topic']).toBe('co.aviz.senders.dev');
    expect(live.headers['apns-push-type']).toBe('alert');
    expect(live.body).toMatchObject({ aps: { alert: { title: expect.stringContaining('Dana'), body: 'wow' } }, url: '/reels.html?v=v1' });
    const jwt = live.headers.authorization.replace(/^bearer /, '');
    const [h, c, sig] = jwt.split('.');
    expect(JSON.parse(Buffer.from(h, 'base64url').toString())).toEqual({ alg: 'ES256', kid: 'KEY1234567' });
    expect(JSON.parse(Buffer.from(c, 'base64url').toString()).iss).toBe('6JUBUYK73K');
    const valid = await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, APNS_PUBLIC, Buffer.from(sig, 'base64url'), new TextEncoder().encode(`${h}.${c}`));
    expect(valid).toBe(true);
    expect(g.calls.filter((x) => x.url.includes('messages:send'))).toHaveLength(1);
    expect(g.paths().filter((p) => p.startsWith('push_tokens/'))).toHaveLength(2);
  });

  it('uses the sandbox host with APNS_SANDBOX=true; partial APNS_* config = no direct APNs', async () => {
    const g = backend({ tokens: [{ token: IOS, user_id: OWNER, platform: 'ios', app_id: 'co.aviz.senders' }] });
    await send(g, '/api/push/send', note, secret, apnsEnv({ APNS_SANDBOX: 'true' }));
    expect(g.calls.some((c) => c.url.startsWith('https://api.sandbox.push.apple.com/3/device/'))).toBe(true);
    const g2 = backend({ tokens: [{ token: IOS, user_id: OWNER, platform: 'ios', app_id: 'co.aviz.senders' }] });
    const partial = await send(g2, '/api/push/send', note, secret, env({ APNS_KEY_ID: 'K', APNS_TEAM_ID: 'T' }));
    expect(await partial.json()).toMatchObject({ sent: 0, failed: 1 });
    expect(isApnsToken(IOS)).toBe(true);
    expect(isApnsToken('abc:APA91b-xyz')).toBe(false);
  });
});

describe('push send (admin)', () => {
  it('refuses non-admins, allows admins, drops external URLs', async () => {
    const body = { user_id: OWNER, title: 'Hi', body: 'x', url: 'https://evil.example' };
    let g = backend({ admin: false });
    expect((await send(g, '/api/push/send', body, await auth())).status).toBe(403);
    g = backend({ admin: true });
    const ok = await send(g, '/api/push/send', body, await auth());
    expect(ok.status).toBe(200);
    const sent = g.calls.find((c) => c.url.includes('messages:send'));
    expect(sent.body.message.data.url).toBeUndefined();
  });
});

describe('helpers', () => {
  it('only follows in-app paths', () => {
    expect(safeUrl('reels.html?v=1')).toBe('/reels.html?v=1');
    expect(safeUrl('https://x.example')).toBe('');
    expect(safeUrl('//x.example')).toBe('');
    expect(safeTarget('javascript:alert(1)')).toBe('');
    expect(safeTarget('/spot.html?id=a')).toBe('/spot.html?id=a');
  });
  it('builds an FCM v1 message with string data', () => {
    const m = buildMessage('tok', { title: 'T', body: 'B', url: '/x', data: { n: 1 } });
    expect(m.message.data).toEqual({ n: '1', url: '/x' });
    expect(m.message.apns.payload.aps.sound).toBe('default');
  });
  it('maps env to app id and push flag', () => {
    expect(appIdForEnv({ VITE_ENV: 'prod' })).toBe('co.aviz.senders');
    expect(appIdForEnv({ VITE_ENV: 'dev' })).toBe('co.aviz.senders.dev');
    expect(pushEnabled({ VITE_PUSH_ENABLED: 'false' })).toBe(false);
  });
});
