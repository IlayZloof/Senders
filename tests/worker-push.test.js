import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import worker from '../worker.js';
import { resetTokenCache, buildMessage } from '../server/fcm.js';
import { safeUrl } from '../server/push.js';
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
  SA_JSON = JSON.stringify({ type: 'service_account', project_id: 'senders-test', client_email: 'fcm@senders-test.iam.gserviceaccount.com', private_key: pem });
});

function env(extra = {}) {
  return {
    SUPABASE_URL: 'https://ref.supabase.co',
    SUPABASE_SERVICE_ROLE_KEY: 'svc',
    FIREBASE_SERVICE_ACCOUNT_JSON: SA_JSON,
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

function fakeBackend({ tokens = [{ token: 'fcm-token-aaaaaaaaaaaaaaaaaaaa', user_id: OWNER }], deadTokens = [], admin = false, deadApns = [] } = {}) {
  const calls = [];
  const fetchMock = vi.fn(async (url, init = {}) => {
    const u = String(url);
    const body = init.body && typeof init.body === 'string' && init.body.startsWith('{') ? JSON.parse(init.body) : init.body;
    calls.push({ url: u, method: init.method || 'GET', body, headers: init.headers || {} });
    if (u.endsWith('/auth/v1/user')) return Response.json({ id: USER });
    if (u.includes('/rest/v1/profiles')) return Response.json([{ id: USER, is_admin: admin, status: 'active' }]);
    if (u.startsWith('https://oauth2.googleapis.com/token')) return Response.json({ access_token: 'ya29.test', expires_in: 3600 });
    if (u.startsWith('https://iid.googleapis.com/iid/v1:batchImport')) {
      return Response.json({ results: [{ apns_token: body.apns_tokens[0], status: 'OK', registration_token: 'fcm-from-apns-bbbbbbbbbbbbbbbb' }] });
    }
    if (u.includes('/rest/v1/push_tokens') && (init.method || 'GET') === 'GET') return Response.json(tokens);
    if (u.includes('/rest/v1/push_tokens')) return new Response(null, { status: 201 });
    if (u.includes('/rest/v1/jump_videos')) return Response.json([{ user_id: OWNER }]);
    if (u.startsWith('https://api.push.apple.com/3/device/') || u.startsWith('https://api.sandbox.push.apple.com/3/device/')) {
      if (deadApns.some((t) => u.endsWith(t))) return Response.json({ reason: 'Unregistered' }, { status: 410 });
      return new Response(null, { status: 200 });
    }
    if (u.includes('fcm.googleapis.com/v1/projects/senders-test/messages:send')) {
      if (deadTokens.includes(body.message.token)) {
        return Response.json({ error: { status: 'NOT_FOUND', details: [{ errorCode: 'UNREGISTERED' }] } }, { status: 404 });
      }
      return Response.json({ name: 'projects/senders-test/messages/1' });
    }
    return new Response('nope', { status: 404 });
  });
  return { calls, fetchMock };
}

afterEach(() => {
  vi.unstubAllGlobals();
  resetTokenCache();
  resetApnsCache();
});

describe('push register', () => {
  it('stores an Android FCM token for the token owner', async () => {
    const { fetchMock, calls } = fakeBackend();
    vi.stubGlobal('fetch', fetchMock);
    const res = await worker.fetch(post('/api/push/register', { token: 'f'.repeat(40), platform: 'android', kind: 'fcm', app_id: 'co.aviz.senders.dev' }, { authorization: 'Bearer user' }), env());
    expect(res.status).toBe(200);
    const upsert = calls.find((c) => c.url.includes('/rest/v1/push_tokens?on_conflict=token'));
    expect(upsert.body).toMatchObject({ token: 'f'.repeat(40), user_id: USER, platform: 'android', app_id: 'co.aviz.senders.dev' });
  });

  it('converts an iOS APNs token to an FCM token first', async () => {
    const { fetchMock, calls } = fakeBackend();
    vi.stubGlobal('fetch', fetchMock);
    const apns = 'ab'.repeat(32);
    const res = await worker.fetch(post('/api/push/register', { token: apns, platform: 'ios', kind: 'apns', app_id: 'co.aviz.senders' }, { authorization: 'Bearer user' }), env());
    expect(res.status).toBe(200);
    const iid = calls.find((c) => c.url.includes('batchImport'));
    expect(iid.body).toEqual({ application: 'co.aviz.senders', sandbox: false, apns_tokens: [apns] });
    expect(iid.headers.access_token_auth).toBe('true');
    const upsert = calls.find((c) => c.url.includes('on_conflict=token'));
    expect(upsert.body.token).toBe('fcm-from-apns-bbbbbbbbbbbbbbbb');
    // the OAuth assertion is a signed RS256 JWT for the service account
    const tokenCall = calls.find((c) => c.url.startsWith('https://oauth2.googleapis.com/token'));
    const assertion = new URLSearchParams(String(tokenCall.body)).get('assertion');
    const claims = JSON.parse(Buffer.from(assertion.split('.')[1], 'base64url').toString());
    expect(claims.iss).toBe('fcm@senders-test.iam.gserviceaccount.com');
    expect(claims.scope).toContain('firebase.messaging');
  });

  it('rejects bad input and missing push config', async () => {
    const { fetchMock } = fakeBackend();
    vi.stubGlobal('fetch', fetchMock);
    const bad = await worker.fetch(post('/api/push/register', { token: 'x', platform: 'android', kind: 'fcm' }, { authorization: 'Bearer user' }), env());
    expect(bad.status).toBe(400);
    const noFirebase = await worker.fetch(post('/api/push/register', { token: 'ab'.repeat(32), platform: 'ios', kind: 'apns', app_id: 'co.aviz.senders' }, { authorization: 'Bearer user' }), env({ FIREBASE_SERVICE_ACCOUNT_JSON: '' }));
    expect(noFirebase.status).toBe(503);
  });
});

describe('push webhook', () => {
  it('requires the shared secret', async () => {
    const { fetchMock } = fakeBackend();
    vi.stubGlobal('fetch', fetchMock);
    const res = await worker.fetch(post('/api/push/webhook', { type: 'INSERT' }, { 'x-push-secret': 'wrong-secret-xxx' }), env());
    expect(res.status).toBe(401);
  });

  it('new comment -> the video owner, dead tokens removed', async () => {
    const { fetchMock, calls } = fakeBackend({ tokens: [{ token: 'live-token-aaaaaaaaaaaaaaaa', user_id: OWNER }, { token: 'dead-token-aaaaaaaaaaaaaaaa', user_id: OWNER }], deadTokens: ['dead-token-aaaaaaaaaaaaaaaa'] });
    vi.stubGlobal('fetch', fetchMock);
    const payload = { type: 'INSERT', table: 'jump_video_comments', record: { video_id: 'v1', user_id: USER, display_name: 'Dana', text: 'wow' } };
    const res = await worker.fetch(post('/api/push/webhook', payload, { 'x-push-secret': 'hook-secret-123' }), env());
    expect(await res.json()).toEqual({ sent: 1, failed: 1, removed: 1 });
    const send = calls.find((c) => c.url.includes('messages:send'));
    expect(send.body.message.data.url).toBe('/reels.html?v=v1');
    expect(calls.some((c) => c.method === 'DELETE' && c.url.includes('dead-token'))).toBe(true);
  });

  it('own comment, unrelated updates -> nothing', async () => {
    const { fetchMock } = fakeBackend();
    vi.stubGlobal('fetch', fetchMock);
    const own = { type: 'INSERT', table: 'jump_video_comments', record: { video_id: 'v1', user_id: OWNER, text: 'me' } };
    expect(await (await worker.fetch(post('/api/push/webhook', own, { 'x-push-secret': 'hook-secret-123' }), env())).json()).toEqual({ sent: 0, ignored: true });
    const same = { type: 'UPDATE', table: 'spots', record: { id: 's', status: 'approved', created_by: OWNER }, old_record: { status: 'approved' } };
    expect(await (await worker.fetch(post('/api/push/webhook', same, { 'x-push-secret': 'hook-secret-123' }), env())).json()).toEqual({ sent: 0, ignored: true });
  });

  it('spot approved and account approved notify the right person', async () => {
    const { fetchMock, calls } = fakeBackend();
    vi.stubGlobal('fetch', fetchMock);
    const spot = { type: 'UPDATE', table: 'spots', record: { id: 's1', name: 'Ein', status: 'approved', created_by: OWNER }, old_record: { status: 'pending' } };
    await worker.fetch(post('/api/push/webhook', spot, { 'x-push-secret': 'hook-secret-123' }), env());
    const acct = { type: 'UPDATE', table: 'profiles', record: { id: OWNER, status: 'active' }, old_record: { status: 'disabled' } };
    await worker.fetch(post('/api/push/webhook', acct, { 'x-push-secret': 'hook-secret-123' }), env());
    const lookups = calls.filter((c) => c.url.includes('/rest/v1/push_tokens?select'));
    expect(lookups).toHaveLength(2);
    lookups.forEach((c) => expect(decodeURIComponent(c.url)).toContain(OWNER));
  });

  it('skips cleanly while Firebase is not configured', async () => {
    const { fetchMock } = fakeBackend();
    vi.stubGlobal('fetch', fetchMock);
    const acct = { type: 'UPDATE', table: 'profiles', record: { id: OWNER, status: 'active' }, old_record: { status: 'disabled' } };
    const res = await worker.fetch(post('/api/push/webhook', acct, { 'x-push-secret': 'hook-secret-123' }), env({ FIREBASE_SERVICE_ACCOUNT_JSON: '' }));
    expect(await res.json()).toMatchObject({ sent: 0, skipped: 'push_not_configured' });
  });
});

describe('direct APNs (APNS_* secrets set)', () => {
  const apnsEnv = (extra = {}) => env({ APNS_KEY_ID: 'KEY1234567', APNS_TEAM_ID: '6JUBUYK73K', APNS_KEY_P8: APNS_P8_B64, ...extra });
  const IOS = 'cd'.repeat(32);

  it('register keeps the raw iOS token (no IID import), even without Firebase', async () => {
    const { fetchMock, calls } = fakeBackend();
    vi.stubGlobal('fetch', fetchMock);
    const res = await worker.fetch(post('/api/push/register', { token: IOS.toUpperCase(), platform: 'ios', kind: 'apns', app_id: 'co.aviz.senders.dev' }, { authorization: 'Bearer user' }), apnsEnv({ FIREBASE_SERVICE_ACCOUNT_JSON: '' }));
    expect(res.status).toBe(200);
    expect(calls.some((c) => c.url.includes('batchImport'))).toBe(false);
    expect(calls.find((c) => c.url.includes('on_conflict=token')).body).toMatchObject({ token: IOS, platform: 'ios', app_id: 'co.aviz.senders.dev' });
  });

  it('sends iOS rows via APNs with an ES256 provider token, Android via FCM, removes 410 tokens', async () => {
    const dead = 'ee'.repeat(32);
    const tokens = [
      { token: IOS, user_id: OWNER, platform: 'ios', app_id: 'co.aviz.senders.dev' },
      { token: dead, user_id: OWNER, platform: 'ios', app_id: 'co.aviz.senders' },
      { token: 'fcm-token-aaaaaaaaaaaaaaaaaaaa', user_id: OWNER, platform: 'android', app_id: 'co.aviz.senders' },
    ];
    const { fetchMock, calls } = fakeBackend({ tokens, deadApns: [dead] });
    vi.stubGlobal('fetch', fetchMock);
    const payload = { type: 'INSERT', table: 'jump_video_comments', record: { video_id: 'v1', user_id: USER, display_name: 'Dana', text: 'wow' } };
    const res = await worker.fetch(post('/api/push/webhook', payload, { 'x-push-secret': 'hook-secret-123' }), apnsEnv());
    expect(await res.json()).toEqual({ sent: 2, failed: 1, removed: 1 });
    const apnsCalls = calls.filter((c) => c.url.includes('push.apple.com'));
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
    expect(calls.filter((x) => x.url.includes('messages:send'))).toHaveLength(1);
    expect(calls.some((x) => x.method === 'DELETE' && x.url.includes(dead))).toBe(true);
  });

  it('uses the sandbox host with APNS_SANDBOX=true; partial APNS_* config = off', async () => {
    const { fetchMock, calls } = fakeBackend({ tokens: [{ token: IOS, user_id: OWNER, platform: 'ios', app_id: 'co.aviz.senders' }] });
    vi.stubGlobal('fetch', fetchMock);
    const acct = { type: 'UPDATE', table: 'profiles', record: { id: OWNER, status: 'active' }, old_record: { status: 'disabled' } };
    await worker.fetch(post('/api/push/webhook', acct, { 'x-push-secret': 'hook-secret-123' }), apnsEnv({ APNS_SANDBOX: 'true' }));
    expect(calls.some((c) => c.url.startsWith('https://api.sandbox.push.apple.com/3/device/'))).toBe(true);
    const partial = await worker.fetch(post('/api/push/webhook', acct, { 'x-push-secret': 'hook-secret-123' }), env({ FIREBASE_SERVICE_ACCOUNT_JSON: '', APNS_KEY_ID: 'K', APNS_TEAM_ID: 'T' }));
    expect(await partial.json()).toMatchObject({ skipped: 'push_not_configured' });
    expect(isApnsToken(IOS)).toBe(true);
    expect(isApnsToken('abc:APA91b-xyz')).toBe(false);
  });
});

describe('FCM project', () => {
  it('sends through FIREBASE_PROJECT_ID (wrangler var) when set', async () => {
    const { fetchMock, calls } = fakeBackend();
    vi.stubGlobal('fetch', fetchMock);
    const acct = { type: 'UPDATE', table: 'profiles', record: { id: OWNER, status: 'active' }, old_record: { status: 'disabled' } };
    await worker.fetch(post('/api/push/webhook', acct, { 'x-push-secret': 'hook-secret-123' }), env({ FIREBASE_PROJECT_ID: 'senders-aviz' }));
    expect(calls.some((c) => c.url === 'https://fcm.googleapis.com/v1/projects/senders-aviz/messages:send')).toBe(true);
  });
});

describe('push send (admin)', () => {
  it('refuses non-admins, allows admins', async () => {
    let backend = fakeBackend({ admin: false });
    vi.stubGlobal('fetch', backend.fetchMock);
    const body = { user_id: OWNER, title: 'Hi', body: 'x', url: 'https://evil.example' };
    expect((await worker.fetch(post('/api/push/send', body, { authorization: 'Bearer u' }), env())).status).toBe(403);
    backend = fakeBackend({ admin: true });
    vi.stubGlobal('fetch', backend.fetchMock);
    const ok = await worker.fetch(post('/api/push/send', body, { authorization: 'Bearer u' }), env());
    expect(ok.status).toBe(200);
    const send = backend.calls.find((c) => c.url.includes('messages:send'));
    expect(send.body.message.data.url).toBeUndefined();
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
