import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import worker, { corsHeaders, allowedOrigins } from '../worker.js';
import { resetTokenCache } from '../server/fcm.js';
import { mediaKeyFromUrl, isMediaKey } from '../server/media.js';
import { PROJECT, fakeBucket, fakeGoogle, idToken, testKeys } from './helpers/fake-google.js';

const ALICE = 'alice-uid';
const BOB = 'bob-uid';
const ADMIN = 'admin-uid';
const NEW = 'new-uid';
let SA = '';

beforeAll(async () => {
  SA = (await testKeys()).saJson;
});

afterEach(() => {
  vi.unstubAllGlobals();
  resetTokenCache();
});

const T0 = new Date('2026-01-01T00:00:00Z');
function baseDocs(extra = {}) {
  return {
    [`profiles/${ALICE}`]: { id: ALICE, display_name: 'Alice', status: 'active', is_admin: false, created_at: T0 },
    [`profiles/${BOB}`]: { id: BOB, display_name: 'Bob', status: 'active', is_admin: false, created_at: T0 },
    [`profiles/${ADMIN}`]: { id: ADMIN, display_name: 'Adm', status: 'active', is_admin: true, created_at: T0 },
    [`profiles/${ADMIN}/private/authority`]: { role: 'admin' },
    [`profiles/${NEW}`]: { id: NEW, display_name: 'New', status: 'pending', is_admin: false, created_at: T0 },
    ...extra,
  };
}

function env(extra = {}) {
  return {
    FIREBASE_SERVICE_ACCOUNT_JSON: SA,
    FIREBASE_PROJECT_ID: PROJECT,
    OWNER_EMAILS: 'owner@test.dev',
    ASSETS: { fetch: () => new Response('asset') },
    ...extra,
  };
}

async function call(path, { method = 'POST', body, uid, token, headers = {}, raw } = {}) {
  const h = { origin: 'capacitor://localhost', ...headers };
  if (!raw) h['content-type'] = 'application/json';
  const bearer = token ?? (uid ? await idToken(uid) : '');
  if (bearer) h.authorization = `Bearer ${bearer}`;
  return new Request(`https://senders.example${path}`, { method, headers: h, body: raw ?? (body ? JSON.stringify(body) : undefined) });
}

async function run(google, req, e = env()) {
  vi.stubGlobal('fetch', google.fetchMock);
  const res = await worker.fetch(await req, e);
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* not json */
  }
  return { status: res.status, json, res, text };
}

describe('CORS + health', () => {
  it('allows the Capacitor origins and keeps * for public endpoints', () => {
    const r = (origin) => new Request('https://x/api', { headers: origin ? { origin } : {} });
    expect(corsHeaders(r('capacitor://localhost'), {})['access-control-allow-origin']).toBe('capacitor://localhost');
    expect(corsHeaders(r('https://localhost'), {})['access-control-allow-origin']).toBe('https://localhost');
    expect(corsHeaders(r('https://evil.example'), {})['access-control-allow-origin']).toBe('*');
    expect(corsHeaders(r('https://evil.example'), {}, { strict: true })['access-control-allow-origin']).toBeUndefined();
    expect(allowedOrigins({ ALLOWED_ORIGINS: 'https://a.example, https://b.example' }).has('https://b.example')).toBe(true);
  });

  it('/api/health reports backend + media wiring without secrets', async () => {
    const g = fakeGoogle();
    const ok = await run(g, call('/api/health', { method: 'GET' }), env({ MEDIA: fakeBucket() }));
    expect(ok.json).toEqual({ backend: true, media: true, project: PROJECT });
    const wrong = await run(g, call('/api/health', { method: 'GET' }), env({ FIREBASE_PROJECT_ID: 'senders-aviz' }));
    expect(wrong.json).toMatchObject({ backend: false, media: false });
  });
});

describe('Firebase ID token verification', () => {
  it('401 without a token, with a token of another project, or a garbage token', async () => {
    const g = fakeGoogle({ docs: baseDocs() });
    expect((await run(g, call('/api/account/bootstrap', {}))).status).toBe(401);
    expect((await run(g, call('/api/account/bootstrap', { token: await idToken(ALICE, { project: 'other' }) }))).status).toBe(401);
    expect((await run(g, call('/api/account/bootstrap', { token: 'a.b.c' }))).status).toBe(401);
  });

  it('503 when the Worker is not wired, or wired to another project (never falls back)', async () => {
    const g = fakeGoogle({ docs: baseDocs() });
    expect((await run(g, call('/api/account/delete', { uid: ALICE, body: { confirm: 'DELETE' } }), env({ FIREBASE_SERVICE_ACCOUNT_JSON: '' }))).json).toEqual({ error: 'not_configured' });
    expect((await run(g, call('/api/account/delete', { uid: ALICE, body: { confirm: 'DELETE' } }), env({ FIREBASE_PROJECT_ID: '' }))).json).toEqual({ error: 'project_not_configured' });
    expect((await run(g, call('/api/account/delete', { uid: ALICE, body: { confirm: 'DELETE' } }), env({ FIREBASE_PROJECT_ID: 'senders-aviz' }))).json).toEqual({ error: 'project_mismatch' });
  });
});

describe('POST /api/account/bootstrap', () => {
  it('creates a pending profile + account for a new sign-in and marks the invitation used', async () => {
    const g = fakeGoogle({ docs: { 'invitations/i1': { id: 'i1', email: 'zed@test.dev', used_at: null, created_at: T0 } } });
    const r = await run(g, call('/api/account/bootstrap', { token: await idToken('zed', { name: 'Zed Z' }) }));
    expect(r.json).toEqual({ status: 'pending', is_admin: false });
    expect(g.read('profiles/zed')).toMatchObject({ id: 'zed', display_name: 'Zed Z', status: 'pending', is_admin: false });
    expect(g.read('accounts/zed')).toMatchObject({ email: 'zed@test.dev' });
    expect(g.read('invitations/i1').used_at).toMatch(/^\d{4}-/);
  });

  it('promotes OWNER_EMAILS (verified) to active superadmin; unverified owners stay pending', async () => {
    const g = fakeGoogle();
    const r = await run(g, call('/api/account/bootstrap', { token: await idToken('own', { email: 'Owner@test.dev' }) }));
    expect(r.json).toEqual({ status: 'active', is_admin: true });
    expect(g.read('profiles/own/private/authority')).toEqual({ role: 'superadmin' });
    const g2 = fakeGoogle();
    const r2 = await run(g2, call('/api/account/bootstrap', { token: await idToken('own2', { email: 'owner@test.dev', emailVerified: false }) }));
    expect(r2.json).toEqual({ status: 'pending', is_admin: false });
  });

  it('AUTO_APPROVE_EMAILS (verified): active but not admin; unverified stays pending', async () => {
    const e = env({ AUTO_APPROVE_EMAILS: 'owner@test.dev, friend@test.dev' });
    const g = fakeGoogle();
    const r = await run(g, call('/api/account/bootstrap', { token: await idToken('fr', { email: 'Friend@test.dev' }) }), e);
    expect(r.json).toEqual({ status: 'active', is_admin: false });
    expect(g.read('profiles/fr')).toMatchObject({ status: 'active', is_admin: false });
    expect(g.read('profiles/fr/private/authority')).toBeFalsy();
    // An existing pending profile is approved too.
    const g2 = fakeGoogle({ docs: baseDocs() });
    const r2 = await run(g2, call('/api/account/bootstrap', { token: await idToken(NEW, { email: 'friend@test.dev' }) }), e);
    expect(r2.json).toEqual({ status: 'active', is_admin: false });
    expect(g2.read(`profiles/${NEW}`)).toMatchObject({ status: 'active', is_admin: false });
    const g3 = fakeGoogle();
    const r3 = await run(g3, call('/api/account/bootstrap', { token: await idToken('fr3', { email: 'friend@test.dev', emailVerified: false }) }), e);
    expect(r3.json).toEqual({ status: 'pending', is_admin: false });
  });
});

describe('POST /api/account/delete', () => {
  const docs = () => baseDocs({
    'jump_videos/v1': { id: 'v1', user_id: ALICE, video_url: `https://senders.example/media/videos/${ALICE}/a.mp4`, created_at: T0 },
    'jump_videos/v2': { id: 'v2', user_id: BOB, video_url: `https://senders.example/media/videos/${BOB}/b.mp4`, created_at: T0 },
    'jump_video_comments/c1': { id: 'c1', video_id: 'v1', user_id: BOB, text: 'on alice reel' },
    'jump_video_comments/c2': { id: 'c2', video_id: 'v2', user_id: ALICE, text: 'alice on bob reel' },
    'jump_video_comments/c3': { id: 'c3', video_id: 'v2', user_id: BOB, text: 'bob on own reel' },
    [`jump_video_likes/v2_${ALICE}`]: { video_id: 'v2', user_id: ALICE },
    [`jump_video_likes/v1_${BOB}`]: { video_id: 'v1', user_id: BOB },
    [`jump_video_saves/v2_${ALICE}`]: { video_id: 'v2', user_id: ALICE },
    'spot_posts/p1': { id: 'p1', user_id: ALICE },
    'meetups/m1': { id: 'm1', user_id: ALICE },
    'spots/s1': { id: 's1', created_by: ALICE, status: 'approved', name: 'S' },
    'reports/r1': { reporter_id: BOB, target_user_id: ALICE, status: 'open' },
    'reports/r2': { reporter_id: ALICE, target_user_id: BOB, status: 'open' },
    [`user_blocks/${BOB}_${ALICE}`]: { blocker_id: BOB, blocked_id: ALICE },
    'push_tokens/h1': { token: 't', user_id: ALICE },
    'audit_log/a1': { admin_user_id: ADMIN, target_user_id: ALICE, action: 'USER_REACTIVATED' },
    [`accounts/${ALICE}`]: { email: 'alice@test.dev' },
  });

  it('400 without the confirm word, nothing deleted', async () => {
    const g = fakeGoogle({ docs: docs() });
    const r = await run(g, call('/api/account/delete', { uid: ALICE, body: {} }));
    expect(r.status).toBe(400);
    expect(g.read(`profiles/${ALICE}`)).not.toBeNull();
  });

  it('deletes R2 files, the user documents (cascade), nulls references, then the Auth user', async () => {
    const g = fakeGoogle({ docs: docs(), authUsers: [{ uid: ALICE, email: 'alice@test.dev' }] });
    const bucket = fakeBucket({ [`videos/${ALICE}/a.mp4`]: 'A', [`avatars/${ALICE}/x.jpg`]: 'P', [`videos/${BOB}/b.mp4`]: 'B' });
    const r = await run(g, call('/api/account/delete', { uid: ALICE, body: { confirm: 'DELETE' } }), env({ MEDIA: bucket }));
    expect(r.status).toBe(200);
    expect(r.res.headers.get('access-control-allow-origin')).toBe('capacitor://localhost');
    expect(r.json).toEqual({ deleted: true, files: 2 });
    expect([...bucket.objects.keys()]).toEqual([`videos/${BOB}/b.mp4`]);
    const left = g.paths();
    for (const gone of [`profiles/${ALICE}`, `accounts/${ALICE}`, 'jump_videos/v1', 'jump_video_comments/c1', 'jump_video_comments/c2',
      `jump_video_likes/v2_${ALICE}`, `jump_video_likes/v1_${BOB}`, `jump_video_saves/v2_${ALICE}`, 'spot_posts/p1', 'meetups/m1',
      'reports/r2', `user_blocks/${BOB}_${ALICE}`, 'push_tokens/h1']) {
      expect(left, gone).not.toContain(gone);
    }
    expect(left).toContain('jump_video_comments/c3');
    expect(g.read('spots/s1').created_by).toBeNull();
    expect(g.read('reports/r1').target_user_id).toBeNull();
    expect(g.read('audit_log/a1').target_user_id).toBeNull();
    expect(g.deletedAuth).toEqual([ALICE]);
  });

  it('409 for the last active admin', async () => {
    const g = fakeGoogle({ docs: baseDocs() });
    const r = await run(g, call('/api/account/delete', { uid: ADMIN, body: { confirm: 'DELETE' } }));
    expect(r.status).toBe(409);
    expect(r.json).toEqual({ error: 'last_admin' });
  });

  it('answers preflight with CORS headers', async () => {
    const r = await worker.fetch(await call('/api/account/delete', { method: 'OPTIONS' }), env());
    expect(r.status).toBe(204);
    expect(r.headers.get('access-control-allow-headers')).toContain('authorization');
    expect(r.headers.get('access-control-allow-methods')).toContain('PUT');
  });
});

describe('media (R2)', () => {
  const upload = (uid, { kind = 'video', type = 'video/mp4', bytes = 'VIDEO' } = {}) =>
    call(`/api/media/upload?kind=${kind}`, { method: 'PUT', uid, raw: bytes, headers: { 'content-type': type, 'content-length': String(bytes.length) } });

  it('approved users upload; the Worker picks the key under their uid', async () => {
    const g = fakeGoogle({ docs: baseDocs() });
    const bucket = fakeBucket();
    const r = await run(g, upload(ALICE), env({ MEDIA: bucket }));
    expect(r.status).toBe(200);
    expect(r.json.key).toMatch(new RegExp(`^videos/${ALICE}/[0-9a-f-]{36}\\.mp4$`));
    expect(r.json.url).toBe(`https://senders.example/media/${r.json.key}`);
    expect(bucket.objects.get(r.json.key).httpMetadata.contentType).toBe('video/mp4');
  });

  it('refuses pending accounts, bad types, oversize and missing bucket', async () => {
    const g = fakeGoogle({ docs: baseDocs() });
    const bucket = fakeBucket();
    expect((await run(g, upload(NEW), env({ MEDIA: bucket }))).json).toEqual({ error: 'not_approved' });
    expect((await run(g, upload(ALICE, { type: 'text/html' }), env({ MEDIA: bucket }))).status).toBe(415);
    const big = call('/api/media/upload?kind=video', { method: 'PUT', uid: ALICE, raw: 'x', headers: { 'content-type': 'video/mp4', 'content-length': String(41 * 1024 * 1024) } });
    expect((await run(g, big, env({ MEDIA: bucket }))).status).toBe(413);
    expect((await run(g, upload(ALICE))).json).toEqual({ error: 'media_not_configured' });
    expect(bucket.objects.size).toBe(0);
  });

  it('a new avatar replaces the old one', async () => {
    const g = fakeGoogle({ docs: baseDocs() });
    const bucket = fakeBucket({ [`avatars/${ALICE}/old.jpg`]: 'old' });
    const r = await run(g, upload(ALICE, { kind: 'avatar', type: 'image/jpeg', bytes: 'JPEG' }), env({ MEDIA: bucket }));
    expect([...bucket.objects.keys()]).toEqual([r.json.key]);
  });

  it('serves /media/<key> publicly with Range support, 404 for unknown keys', async () => {
    const bucket = fakeBucket({ [`videos/${ALICE}/a.mp4`]: '0123456789' });
    const full = await worker.fetch(new Request(`https://senders.example/media/videos/${ALICE}/a.mp4`), env({ MEDIA: bucket }));
    expect(full.status).toBe(200);
    expect(await full.text()).toBe('0123456789');
    expect(full.headers.get('accept-ranges')).toBe('bytes');
    const part = await worker.fetch(new Request(`https://senders.example/media/videos/${ALICE}/a.mp4`, { headers: { range: 'bytes=2-5' } }), env({ MEDIA: bucket }));
    expect(part.status).toBe(206);
    expect(part.headers.get('content-range')).toBe('bytes 2-5/10');
    expect(await part.text()).toBe('2345');
    expect((await worker.fetch(new Request('https://senders.example/media/secret/x'), env({ MEDIA: bucket }))).status).toBe(404);
    expect((await worker.fetch(new Request('https://senders.example/media/videos/../x'), env({ MEDIA: bucket }))).status).toBe(404);
  });

  it('parses media keys from stored URLs', () => {
    expect(mediaKeyFromUrl('https://senders-ops.ilay-zloof.workers.dev/media/videos/u1/a.mp4?x=1')).toBe('videos/u1/a.mp4');
    expect(mediaKeyFromUrl('https://x.supabase.co/storage/v1/object/public/jump-videos/u1/a.mp4')).toBe('');
    expect(isMediaKey('videos/u1/../a.mp4')).toBe(false);
  });
});

describe('reels', () => {
  it('publish needs the caller\'s own uploaded object', async () => {
    const g = fakeGoogle({ docs: baseDocs() });
    const bucket = fakeBucket({ [`videos/${ALICE}/a.mp4`]: 'A' });
    const bad = await run(g, call('/api/reels/publish', { uid: ALICE, body: { key: `videos/${BOB}/a.mp4`, spot_id: 's1' } }), env({ MEDIA: bucket }));
    expect(bad.json).toEqual({ error: 'bad_key' });
    const missing = await run(g, call('/api/reels/publish', { uid: ALICE, body: { key: `videos/${ALICE}/none.mp4`, spot_id: 's1' } }), env({ MEDIA: bucket }));
    expect(missing.status).toBe(404);
    const ok = await run(g, call('/api/reels/publish', { uid: ALICE, body: { key: `videos/${ALICE}/a.mp4`, spot_name: 'Ein Gev', caption: 'wow' } }), env({ MEDIA: bucket }));
    expect(ok.status).toBe(200);
    expect(ok.json).toMatchObject({ user_id: ALICE, display_name: 'Alice', spot_id: 'custom:Ein Gev', spot_name: 'Ein Gev', caption: 'wow', video_url: `https://senders.example/media/videos/${ALICE}/a.mp4` });
    expect(g.read(`jump_videos/${ok.json.id}`).user_id).toBe(ALICE);
  });

  it('delete: owner or admin; cascades comments/likes/saves and the file', async () => {
    const docs = baseDocs({
      'jump_videos/v1': { id: 'v1', user_id: ALICE, video_url: `https://senders.example/media/videos/${ALICE}/a.mp4` },
      'jump_video_comments/c1': { video_id: 'v1', user_id: BOB },
      [`jump_video_likes/v1_${BOB}`]: { video_id: 'v1', user_id: BOB },
    });
    const g = fakeGoogle({ docs });
    const bucket = fakeBucket({ [`videos/${ALICE}/a.mp4`]: 'A' });
    expect((await run(g, call('/api/reels/delete', { uid: BOB, body: { id: 'v1' } }), env({ MEDIA: bucket }))).status).toBe(403);
    expect((await run(g, call('/api/reels/delete', { uid: ADMIN, body: { id: 'v1' } }), env({ MEDIA: bucket }))).status).toBe(200);
    expect(g.paths().filter((p) => /v1/.test(p))).toEqual([]);
    expect(bucket.objects.size).toBe(0);
  });

  it('comment: written by the Worker, pushes the reel owner but not for own comments', async () => {
    const docs = baseDocs({
      'jump_videos/v1': { id: 'v1', user_id: ALICE },
      'push_tokens/h1': { token: 'fcm-token-aaaaaaaaaaaaaaaaaaaa', user_id: ALICE, platform: 'android' },
    });
    const g = fakeGoogle({ docs });
    const r = await run(g, call('/api/reels/comment', { uid: BOB, body: { video_id: 'v1', text: ' nice ' } }));
    expect(r.json).toMatchObject({ video_id: 'v1', user_id: BOB, display_name: 'Bob', text: 'nice' });
    const send = g.calls.find((c) => c.url.includes('messages:send'));
    expect(send.body.message.data.url).toBe('/reels.html?v=v1');
    expect(send.body.message.notification.title).toContain('Bob');
    const g2 = fakeGoogle({ docs });
    await run(g2, call('/api/reels/comment', { uid: ALICE, body: { video_id: 'v1', text: 'me' } }));
    expect(g2.calls.some((c) => c.url.includes('messages:send'))).toBe(false);
    expect((await run(g2, call('/api/reels/comment', { uid: NEW, body: { video_id: 'v1', text: 'x' } }))).status).toBe(403);
  });
});

describe('admin', () => {
  it('only active admins; approving a user pushes them and writes the audit log', async () => {
    const docs = baseDocs({ 'push_tokens/h1': { token: 'fcm-token-aaaaaaaaaaaaaaaaaaaa', user_id: NEW, platform: 'android' } });
    const g = fakeGoogle({ docs });
    expect((await run(g, call('/api/admin/users/status', { uid: ALICE, body: { user_id: NEW, status: 'active' } }))).status).toBe(403);
    const r = await run(g, call('/api/admin/users/status', { uid: ADMIN, body: { user_id: NEW, status: 'active' } }));
    expect(r.json).toEqual({ id: NEW, status: 'active', changed: true });
    expect(g.read(`profiles/${NEW}`).status).toBe('active');
    expect(g.paths().some((p) => p.startsWith('audit_log/'))).toBe(true);
    expect(g.calls.find((c) => c.url.includes('messages:send')).body.message.notification.title).toContain('אושר');
  });

  it('guards: no disabling yourself, never the last admin', async () => {
    const g = fakeGoogle({ docs: baseDocs() });
    expect((await run(g, call('/api/admin/users/status', { uid: ADMIN, body: { user_id: ADMIN, status: 'disabled' } }))).json).toEqual({ error: 'cannot_disable_self' });
    expect((await run(g, call('/api/admin/users/role', { uid: ADMIN, body: { user_id: ADMIN, admin: false } }))).json).toEqual({ error: 'last_admin' });
    expect((await run(g, call('/api/admin/users/delete', { uid: ADMIN, body: { user_id: ADMIN } }))).json).toEqual({ error: 'cannot_delete_self' });
  });

  it('role changes write the server-only authority + the profile mirror', async () => {
    const g = fakeGoogle({ docs: baseDocs() });
    await run(g, call('/api/admin/users/role', { uid: ADMIN, body: { user_id: BOB, admin: true } }));
    expect(g.read(`profiles/${BOB}/private/authority`)).toEqual({ role: 'admin' });
    expect(g.read(`profiles/${BOB}`).is_admin).toBe(true);
    await run(g, call('/api/admin/users/role', { uid: ADMIN, body: { user_id: BOB, admin: false } }));
    expect(g.read(`profiles/${BOB}/private/authority`)).toEqual({});
    expect(g.read(`profiles/${BOB}`).is_admin).toBe(false);
  });

  it('a disabled admin is no admin; an owner email always is', async () => {
    const docs = baseDocs({ [`profiles/${ADMIN}`]: { id: ADMIN, status: 'disabled', is_admin: true } });
    const g = fakeGoogle({ docs });
    expect((await run(g, call('/api/admin/users/status', { uid: ADMIN, body: { user_id: NEW, status: 'active' } }))).status).toBe(403);
    const owner = await idToken('own', { email: 'owner@test.dev' });
    expect((await run(g, call('/api/admin/users/status', { token: owner, body: { user_id: NEW, status: 'active' } }))).status).toBe(200);
  });

  it('delete user: cascade + Auth user + audit entry', async () => {
    const g = fakeGoogle({ docs: baseDocs({ [`accounts/${BOB}`]: { email: 'bob@test.dev' } }), authUsers: [{ uid: BOB, email: 'bob@test.dev' }] });
    const r = await run(g, call('/api/admin/users/delete', { uid: ADMIN, body: { user_id: BOB } }), env({ MEDIA: fakeBucket() }));
    expect(r.json).toMatchObject({ id: BOB, deleted: true });
    expect(g.read(`profiles/${BOB}`)).toBeNull();
    expect(g.deletedAuth).toEqual([BOB]);
    const audit = g.paths().filter((p) => p.startsWith('audit_log/')).map((p) => g.read(p));
    expect(audit.some((a) => a.action === 'USER_DELETED' && a.details.includes('bob@test.dev'))).toBe(true);
  });

  it('spot moderation: approve / reject + push to the creator', async () => {
    const docs = baseDocs({
      'spots/s1': { id: 's1', name: 'Ein', status: 'pending', created_by: BOB },
      'push_tokens/h1': { token: 'fcm-token-aaaaaaaaaaaaaaaaaaaa', user_id: BOB, platform: 'android' },
    });
    const g = fakeGoogle({ docs });
    const r = await run(g, call('/api/admin/spots/moderate', { uid: ADMIN, body: { spot_id: 's1', action: 'approve' } }));
    expect(r.json).toMatchObject({ id: 's1', status: 'approved', changed: true });
    expect(g.read('spots/s1').status).toBe('approved');
    expect(g.calls.find((c) => c.url.includes('messages:send')).body.message.data.url).toBe('/spot.html?id=s1');
    const rej = await run(g, call('/api/admin/spots/moderate', { uid: ADMIN, body: { spot_id: 's1', action: 'reject' } }));
    expect(rej.json.status).toBe('rejected');
    expect((await run(g, call('/api/admin/spots/moderate', { uid: ALICE, body: { spot_id: 's1', action: 'approve' } }))).status).toBe(403);
  });
});
