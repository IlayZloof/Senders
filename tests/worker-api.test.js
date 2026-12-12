import { afterEach, describe, expect, it, vi } from 'vitest';
import worker, { corsHeaders, allowedOrigins } from '../worker.js';
import { storagePathFromUrl } from '../server/supabase.js';

const ENV = {
  SUPABASE_URL: 'https://ref.supabase.co',
  SUPABASE_SERVICE_ROLE_KEY: 'test-service-key',
  ASSETS: { fetch: () => new Response('asset') },
};
const USER = '11111111-1111-1111-1111-111111111111';

function req(path, { method = 'POST', body, token = 'user-token', origin = 'capacitor://localhost' } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (token) headers.authorization = `Bearer ${token}`;
  if (origin) headers.origin = origin;
  return new Request(`https://senders.example${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
}

/** Fake Supabase: records calls, answers by URL. */
function fakeSupabase({ files = ['a.mp4', 'b.mov'], rpcError = null, userOk = true } = {}) {
  const calls = [];
  const fetchMock = vi.fn(async (url, init = {}) => {
    const u = String(url);
    calls.push({ url: u, method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : null });
    if (u.endsWith('/auth/v1/user')) {
      return userOk ? Response.json({ id: USER, email: 'u@x.com' }) : new Response('{}', { status: 401 });
    }
    if (u.includes('/storage/v1/object/list/jump-videos')) {
      return Response.json(files.map((name) => ({ name, id: `id-${name}` })).concat([{ name: 'folder', id: null }]));
    }
    if (u.includes('/rest/v1/jump_videos')) {
      return Response.json([{ video_url: `https://ref.supabase.co/storage/v1/object/public/jump-videos/${USER}/a.mp4` }, { video_url: 'https://elsewhere/x.mp4' }]);
    }
    if (u.endsWith('/storage/v1/object/jump-videos') && init.method === 'DELETE') {
      return Response.json(JSON.parse(init.body).prefixes.map((name) => ({ name })));
    }
    if (u.endsWith('/rest/v1/rpc/delete_account_data')) {
      return rpcError ? new Response(JSON.stringify(rpcError), { status: 400 }) : new Response(null, { status: 204 });
    }
    return new Response('not found', { status: 404 });
  });
  return { calls, fetchMock };
}

afterEach(() => vi.unstubAllGlobals());

describe('CORS', () => {
  it('allows the Capacitor origins and keeps * for public endpoints', () => {
    const r = (origin) => new Request('https://x/api', { headers: origin ? { origin } : {} });
    expect(corsHeaders(r('capacitor://localhost'), {})['access-control-allow-origin']).toBe('capacitor://localhost');
    expect(corsHeaders(r('https://localhost'), {})['access-control-allow-origin']).toBe('https://localhost');
    expect(corsHeaders(r('https://evil.example'), {})['access-control-allow-origin']).toBe('*');
    expect(corsHeaders(r('https://evil.example'), {}, { strict: true })['access-control-allow-origin']).toBeUndefined();
    expect(allowedOrigins({ ALLOWED_ORIGINS: 'https://a.example, https://b.example' }).has('https://b.example')).toBe(true);
  });
});

describe('storagePathFromUrl', () => {
  it('extracts bucket paths from public URLs only', () => {
    expect(storagePathFromUrl('https://r.supabase.co/storage/v1/object/public/jump-videos/u%201/a.mp4?x=1', 'jump-videos')).toBe('u 1/a.mp4');
    expect(storagePathFromUrl('https://cdn.example/a.mp4', 'jump-videos')).toBe('');
  });
});

describe('POST /api/account/delete', () => {
  it('503 when the Worker secrets are missing', async () => {
    const res = await worker.fetch(req('/api/account/delete', { body: { confirm: 'DELETE' } }), { ASSETS: ENV.ASSETS });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'not_configured' });
  });

  it('401 without a valid token', async () => {
    const { fetchMock } = fakeSupabase({ userOk: false });
    vi.stubGlobal('fetch', fetchMock);
    const res = await worker.fetch(req('/api/account/delete', { body: { confirm: 'DELETE' } }), ENV);
    expect(res.status).toBe(401);
    const noToken = await worker.fetch(req('/api/account/delete', { body: { confirm: 'DELETE' }, token: '' }), ENV);
    expect(noToken.status).toBe(401);
  });

  it('400 without the confirm word', async () => {
    const { fetchMock, calls } = fakeSupabase();
    vi.stubGlobal('fetch', fetchMock);
    const res = await worker.fetch(req('/api/account/delete', { body: {} }), ENV);
    expect(res.status).toBe(400);
    expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
  });

  it('deletes the files, then the account rows, for the token owner only', async () => {
    const { fetchMock, calls } = fakeSupabase();
    vi.stubGlobal('fetch', fetchMock);
    const res = await worker.fetch(req('/api/account/delete', { body: { confirm: 'DELETE' } }), ENV);
    expect(res.status).toBe(200);
    expect(res.headers.get('access-control-allow-origin')).toBe('capacitor://localhost');
    expect(await res.json()).toEqual({ deleted: true, files: 2 });
    const del = calls.find((c) => c.method === 'DELETE');
    expect(del.body.prefixes.sort()).toEqual([`${USER}/a.mp4`, `${USER}/b.mov`]);
    const rpcCall = calls.find((c) => c.url.endsWith('/rpc/delete_account_data'));
    expect(rpcCall.body).toEqual({ target_id: USER });
    expect(calls.indexOf(del)).toBeLessThan(calls.indexOf(rpcCall));
  });

  it('409 for the last active admin', async () => {
    const { fetchMock } = fakeSupabase({ rpcError: { message: 'cannot delete the last active admin' } });
    vi.stubGlobal('fetch', fetchMock);
    const res = await worker.fetch(req('/api/account/delete', { body: { confirm: 'DELETE' } }), ENV);
    expect(res.status).toBe(409);
  });

  it('answers preflight with CORS headers', async () => {
    const res = await worker.fetch(req('/api/account/delete', { method: 'OPTIONS', token: '' }), ENV);
    expect(res.status).toBe(204);
    expect(res.headers.get('access-control-allow-headers')).toContain('authorization');
  });
});
