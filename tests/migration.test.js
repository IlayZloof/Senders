import { describe, expect, it } from 'vitest';
import {
  TABLES, authUserRecord, avatarKeyFor, convertTimestamps, groupIdentities, mediaUrlFor, parseImageDataUrl,
  rowToDoc, safeDocId, splitProfile, storagePathFromUrl, videoKeyFor,
} from '../migration/transform.mjs';
import { isMediaKey, mediaKeyFromUrl } from '../server/media.js';

const UID = '3f1c2a4e-0b9d-4c55-9a51-2a1f0c3b7d10';
const spec = (t) => TABLES.find((s) => s.table === t);

describe('migration transforms', () => {
  it('converts timestamp columns to Dates and leaves the rest', () => {
    const out = convertTimestamps({ created_at: '2025-03-01 10:00:00+00', text: '2025', meetup_at: '2025-04-01T08:00:00Z', lat: '32.1' });
    expect(out.lat).toBe(32.1);
    expect(out.created_at).toBeInstanceOf(Date);
    expect(out.created_at.toISOString()).toBe('2025-03-01T10:00:00.000Z');
    expect(out.meetup_at.toISOString()).toBe('2025-04-01T08:00:00.000Z');
    expect(out.text).toBe('2025');
  });

  it('splits profiles: email to accounts, admin role to the server-only authority doc', () => {
    const { profile, account, authority } = splitProfile(
      { id: UID, display_name: 'Rider', email: 'Rider@X.com', is_admin: true, status: 'active', created_at: '2025-01-01T00:00:00Z' },
    );
    expect(profile).not.toHaveProperty('email');
    expect(profile.status).toBe('active');
    expect(account.email).toBe('rider@x.com');
    expect(authority).toEqual({ role: 'admin' });
    const owner = splitProfile({ id: 'o1', email: 'owner@x.com', status: 'pending' }, { ownerEmails: ['owner@x.com'] });
    expect(owner.profile.status).toBe('active');
    expect(owner.authority).toEqual({ role: 'superadmin' });
    expect(splitProfile({ id: 'u2', email: 'a@b.c' }).authority).toBeNull();
  });

  it('derives deterministic ids for likes, saves and blocks (same as the client)', () => {
    expect(rowToDoc(spec('jump_video_likes'), { video_id: 'v1', user_id: UID, created_at: '2025-01-01T00:00:00Z' }).path)
      .toBe(`jump_video_likes/v1_${UID}`);
    expect(rowToDoc(spec('jump_video_saves'), { video_id: 'v1', user_id: UID }).path).toBe(`jump_video_saves/v1_${UID}`);
    expect(rowToDoc(spec('user_blocks'), { blocker_id: 'a', blocked_id: 'b' }).path).toBe('user_blocks/a_b');
    const report = rowToDoc(spec('reports'), { id: 'r1', context: { a: 1 } });
    expect(report.data.context).toBe('{"a":1}');
  });

  it('refuses unsafe document ids', () => {
    expect(() => safeDocId('a/b')).toThrow();
    expect(() => safeDocId('__x__')).toThrow();
    expect(safeDocId('custom:spot-1')).toBe('custom:spot-1');
  });

  it('maps Supabase Storage video URLs to R2 keys the Worker accepts', () => {
    const url = `https://abc.supabase.co/storage/v1/object/public/jump-videos/${UID}/1700000000-clip.mp4`;
    const p = storagePathFromUrl(url);
    expect(p).toBe(`${UID}/1700000000-clip.mp4`);
    const key = videoKeyFor(p, UID);
    expect(key).toBe(`videos/${UID}/1700000000-clip.mp4`);
    expect(isMediaKey(key)).toBe(true);
    const newUrl = mediaUrlFor('https://senders.example/media/', key);
    expect(mediaKeyFromUrl(newUrl)).toBe(key);
    expect(storagePathFromUrl('https://cdn.example/x.mp4')).toBe('');
    expect(videoKeyFor('weird name.mp4', UID)).toBe(`videos/${UID}/weird_name.mp4`);
  });

  it('moves data-URL avatars to deterministic R2 keys', () => {
    const parsed = parseImageDataUrl(`data:image/png;base64,${Buffer.from('png').toString('base64')}`);
    expect(parsed.type).toBe('image/png');
    expect(parsed.bytes.toString()).toBe('png');
    expect(parseImageDataUrl('https://lh3.googleusercontent.com/a')).toBeNull();
    const key = avatarKeyFor(UID, 'png', 'ab'.repeat(32));
    expect(isMediaKey(key)).toBe(true);
  });

  it('builds firebase auth:import BCRYPT records keeping the Supabase UUID and Google identity', () => {
    const hash = '$2a$10$abcdefghijklmnopqrstuuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ012';
    const ids = groupIdentities([
      { user_id: UID, provider: 'email', provider_id: UID, identity_data: {} },
      { user_id: UID, provider: 'google', provider_id: '1092', identity_data: { email: 'R@x.com', full_name: 'Rider', avatar_url: 'https://p/1' } },
    ]);
    const rec = authUserRecord({
      id: UID, email: 'R@x.com', encrypted_password: hash, email_confirmed_at: '2025-01-01T00:00:00Z',
      created_at: '2025-01-01T00:00:00Z', raw_user_meta_data: { full_name: 'Rider' },
    }, ids.get(UID));
    expect(rec.localId).toBe(UID);
    expect(rec.email).toBe('r@x.com');
    expect(rec.emailVerified).toBe(true);
    expect(Buffer.from(rec.passwordHash, 'base64').toString()).toBe(hash);
    expect(rec.providerUserInfo).toEqual([{ providerId: 'google.com', rawId: '1092', email: 'r@x.com', displayName: 'Rider', photoUrl: 'https://p/1' }]);
    expect(rec.createdAt).toBe(String(Date.parse('2025-01-01T00:00:00Z')));
    const googleOnly = authUserRecord({ id: 'g1', email: 'g@x.com', encrypted_password: '' }, []);
    expect(googleOnly).not.toHaveProperty('passwordHash');
  });
});
