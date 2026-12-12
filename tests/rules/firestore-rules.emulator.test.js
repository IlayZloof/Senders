/**
 * firestore.rules against the local Firestore emulator. Skipped unless FIRESTORE_EMULATOR_HOST is set:
 *   npm run test:rules        (starts the emulator jar itself, scripts/test-rules.mjs)
 * Never touches a real project (demo-senders).
 */
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, it } from 'vitest';
import {
  assertFails,
  assertSucceeds,
  initializeTestEnvironment,
} from '@firebase/rules-unit-testing';
import {
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  collection,
  query,
  serverTimestamp,
  setDoc,
  Timestamp,
  updateDoc,
  where,
} from 'firebase/firestore';

const host = process.env.FIRESTORE_EMULATOR_HOST || '';
const [hostName, hostPort] = host.split(':');

let env;
const ALICE = 'alice'; // approved user
const BOB = 'bob'; // approved user
const PENDING = 'pat'; // pending (waiting page)
const ADMIN = 'adm'; // approved + authority role admin

const db = (uid, email = `${uid}@test.dev`) => env.authenticatedContext(uid, { email }).firestore();
const anon = () => env.unauthenticatedContext().firestore();

async function seed(fn) {
  await env.withSecurityRulesDisabled(async (ctx) => fn(ctx.firestore()));
}

describe.skipIf(!host)('firestore.rules (emulator)', () => {
  beforeAll(async () => {
    env = await initializeTestEnvironment({
      projectId: 'demo-senders',
      firestore: { host: hostName, port: Number(hostPort), rules: readFileSync('firestore.rules', 'utf8') },
    });
  });
  afterAll(async () => {
    await env?.cleanup();
  });
  beforeEach(async () => {
    await env.clearFirestore();
    const now = Timestamp.now();
    await seed(async (s) => {
      for (const [uid, status] of [[ALICE, 'active'], [BOB, 'active'], [PENDING, 'pending'], [ADMIN, 'active']]) {
        await setDoc(doc(s, 'profiles', uid), { id: uid, display_name: uid, status, is_admin: uid === ADMIN, created_at: now });
      }
      await setDoc(doc(s, 'profiles', ADMIN, 'private', 'authority'), { role: 'admin' });
      await setDoc(doc(s, 'jump_videos', 'v1'), {
        id: 'v1', user_id: ALICE, display_name: 'alice', spot_id: 's1', spot_name: 'S', caption: 'c',
        video_url: 'https://x/media/videos/alice/a.mp4', created_at: now,
      });
      await setDoc(doc(s, 'jump_video_comments', 'c1'), { id: 'c1', video_id: 'v1', user_id: BOB, display_name: 'bob', text: 'hi', created_at: now });
      await setDoc(doc(s, 'spots', 'p1'), { id: 'p1', name: 'Pending', region: 'north', lat: 1, lng: 2, status: 'pending', created_by: BOB, created_at: now });
      await setDoc(doc(s, 'spots', 'a1'), { id: 'a1', name: 'Approved', region: 'north', lat: 1, lng: 2, status: 'approved', created_by: BOB, created_at: now });
      await setDoc(doc(s, 'push_tokens', 't1'), { token: 'tok', user_id: ALICE, platform: 'android', app_id: 'co.aviz.senders' });
    });
  });

  describe('profiles + approval', () => {
    it('a new user creates only a pending, non-admin profile of their own', async () => {
      const base = { id: 'neo', display_name: 'Neo', created_at: serverTimestamp() };
      await assertFails(setDoc(doc(db('neo'), 'profiles', 'neo'), { ...base, status: 'active' }));
      await assertFails(setDoc(doc(db('neo'), 'profiles', 'neo'), { ...base, status: 'pending', is_admin: true }));
      await assertFails(setDoc(doc(db('neo'), 'profiles', 'other'), { ...base, id: 'other', status: 'pending' }));
      await assertSucceeds(setDoc(doc(db('neo'), 'profiles', 'neo'), { ...base, status: 'pending', is_admin: false }));
    });

    it('users edit name/bio/avatar but never status or is_admin', async () => {
      await assertSucceeds(updateDoc(doc(db(ALICE), 'profiles', ALICE), { display_name: 'Alice', bio: 'hey' }));
      await assertFails(updateDoc(doc(db(PENDING), 'profiles', PENDING), { status: 'active' }));
      await assertFails(updateDoc(doc(db(ALICE), 'profiles', ALICE), { is_admin: true }));
      await assertFails(updateDoc(doc(db(ALICE), 'profiles', BOB), { display_name: 'x' }));
      await assertFails(updateDoc(doc(db(ADMIN), 'profiles', BOB), { status: 'disabled' }));
      await assertFails(updateDoc(doc(db(ALICE), 'profiles', ALICE), { avatar_url: `data:image/png;base64,${'A'.repeat(3000)}` }));
    });

    describe('owner auto-approval (isOwnerEmail)', () => {
      const ownerDb = (uid, email, verified) =>
        env.authenticatedContext(uid, { email, email_verified: verified }).firestore();
      const base = (uid) => ({ id: uid, display_name: 'Own', created_at: serverTimestamp() });

      it('a verified owner creates an active profile; unverified owners and non-owners cannot', async () => {
        await assertSucceeds(setDoc(doc(ownerDb('o1', 'ilay.zloof@gmail.com', true), 'profiles', 'o1'), { ...base('o1'), status: 'active', is_admin: false }));
        await assertSucceeds(setDoc(doc(ownerDb('o2', 'AvizAviz@gmail.com', true), 'profiles', 'o2'), { ...base('o2'), status: 'active' }));
        await assertFails(setDoc(doc(ownerDb('o3', 'ilay.zloof@gmail.com', false), 'profiles', 'o3'), { ...base('o3'), status: 'active' }));
        await assertFails(setDoc(doc(ownerDb('o4', 'someone@gmail.com', true), 'profiles', 'o4'), { ...base('o4'), status: 'active' }));
        // ...and only their own profile.
        await assertFails(setDoc(doc(ownerDb('o5', 'ilay.zloof@gmail.com', true), 'profiles', 'o6'), { ...base('o6'), status: 'active' }));
      });

      it('a verified owner flips only their own pending -> active (status only)', async () => {
        await assertFails(updateDoc(doc(ownerDb(PENDING, 'ilay.zloof@gmail.com', false), 'profiles', PENDING), { status: 'active' }));
        await assertFails(updateDoc(doc(ownerDb(PENDING, 'someone@gmail.com', true), 'profiles', PENDING), { status: 'active' }));
        await assertFails(updateDoc(doc(ownerDb(PENDING, 'ilay.zloof@gmail.com', true), 'profiles', PENDING), { status: 'active', is_admin: true }));
        await assertFails(updateDoc(doc(ownerDb(PENDING, 'ilay.zloof@gmail.com', true), 'profiles', PENDING), { status: 'disabled' }));
        await assertFails(updateDoc(doc(ownerDb(BOB, 'ilay.zloof@gmail.com', true), 'profiles', PENDING), { status: 'active' }));
        await assertSucceeds(updateDoc(doc(ownerDb(PENDING, 'ilay.zloof@gmail.com', true), 'profiles', PENDING), { status: 'active' }));
      });

      it('a disabled owner cannot re-activate themselves', async () => {
        await seed((s) => updateDoc(doc(s, 'profiles', ALICE), { status: 'disabled' }));
        await assertFails(updateDoc(doc(ownerDb(ALICE, 'ilay.zloof@gmail.com', true), 'profiles', ALICE), { status: 'active' }));
      });

      it('owners never get is_admin or the authority role from the client', async () => {
        const o = ownerDb('o7', 'ilay.zloof@gmail.com', true);
        await assertFails(setDoc(doc(o, 'profiles', 'o7'), { ...base('o7'), status: 'active', is_admin: true }));
        await assertSucceeds(setDoc(doc(o, 'profiles', 'o7'), { ...base('o7'), status: 'active' }));
        await assertFails(updateDoc(doc(o, 'profiles', 'o7'), { is_admin: true }));
        await assertFails(setDoc(doc(o, 'profiles', 'o7', 'private', 'authority'), { role: 'superadmin' }));
        await assertFails(setDoc(doc(o, 'profiles', 'o7', 'private', 'authority'), { role: 'admin' }));
      });
    });

    it('the admin role is server-only', async () => {
      await assertFails(setDoc(doc(db(ALICE), 'profiles', ALICE, 'private', 'authority'), { role: 'admin' }));
      await assertFails(setDoc(doc(db(ADMIN), 'profiles', ALICE, 'private', 'authority'), { role: 'admin' }));
      await assertSucceeds(getDoc(doc(db(ADMIN), 'profiles', ADMIN, 'private', 'authority')));
      await assertFails(getDoc(doc(db(BOB), 'profiles', ADMIN, 'private', 'authority')));
    });

    it('accounts: own email only, read by owner and admins', async () => {
      await assertFails(setDoc(doc(db(ALICE), 'accounts', ALICE), { email: 'other@test.dev', created_at: serverTimestamp(), last_login_at: serverTimestamp() }));
      await assertSucceeds(setDoc(doc(db(ALICE), 'accounts', ALICE), { email: 'alice@test.dev', created_at: serverTimestamp(), last_login_at: serverTimestamp() }));
      await assertFails(getDoc(doc(db(BOB), 'accounts', ALICE)));
      await assertSucceeds(getDoc(doc(db(ADMIN), 'accounts', ALICE)));
      await assertSucceeds(getDocs(collection(db(ADMIN), 'accounts')));
      await assertFails(getDocs(collection(db(BOB), 'accounts')));
    });

    it('signed-out visitors read nothing', async () => {
      await assertFails(getDoc(doc(anon(), 'profiles', ALICE)));
      await assertFails(getDoc(doc(anon(), 'jump_videos', 'v1')));
    });
  });

  describe('spots moderation', () => {
    const spot = (id, extra = {}) => ({ id, name: 'New', region: 'center', lat: 31, lng: 34, status: 'pending', created_at: serverTimestamp(), ...extra });

    it('only approved users submit, and only as pending', async () => {
      await assertFails(setDoc(doc(db(PENDING), 'spots', 'n1'), spot('n1', { created_by: PENDING })));
      await assertFails(setDoc(doc(db(ALICE), 'spots', 'n1'), spot('n1', { created_by: ALICE, status: 'approved' })));
      await assertFails(setDoc(doc(db(ALICE), 'spots', 'n1'), spot('n1', { created_by: BOB })));
      await assertSucceeds(setDoc(doc(db(ALICE), 'spots', 'n1'), spot('n1', { created_by: ALICE })));
      await assertSucceeds(setDoc(doc(db(ADMIN), 'spots', 'n2'), spot('n2', { created_by: ADMIN, status: 'approved' })));
    });

    it('pending spots: creator and admins only; approved: approved users', async () => {
      await assertSucceeds(getDoc(doc(db(BOB), 'spots', 'p1')));
      await assertFails(getDoc(doc(db(ALICE), 'spots', 'p1')));
      await assertSucceeds(getDoc(doc(db(ADMIN), 'spots', 'p1')));
      await assertSucceeds(getDocs(query(collection(db(ALICE), 'spots'), where('status', '==', 'approved'))));
      await assertFails(getDocs(collection(db(ALICE), 'spots')));
      await assertFails(getDoc(doc(db(PENDING), 'spots', 'a1')));
      await assertSucceeds(getDocs(query(collection(db(ADMIN), 'spots'), where('status', '==', 'pending'))));
    });

    it('only admins change spots', async () => {
      await assertFails(updateDoc(doc(db(BOB), 'spots', 'p1'), { status: 'approved' }));
      await assertSucceeds(updateDoc(doc(db(ADMIN), 'spots', 'a1'), { status: 'deleted' }));
    });
  });

  describe('reels', () => {
    it('publishing and deleting reels is server-only; owners edit the caption', async () => {
      await assertFails(setDoc(doc(db(ALICE), 'jump_videos', 'v2'), { id: 'v2', user_id: ALICE, video_url: 'x' }));
      await assertFails(deleteDoc(doc(db(ALICE), 'jump_videos', 'v1')));
      await assertSucceeds(updateDoc(doc(db(ALICE), 'jump_videos', 'v1'), { caption: 'new' }));
      await assertFails(updateDoc(doc(db(ALICE), 'jump_videos', 'v1'), { user_id: BOB }));
      await assertFails(updateDoc(doc(db(BOB), 'jump_videos', 'v1'), { caption: 'mine' }));
      await assertSucceeds(updateDoc(doc(db(ADMIN), 'jump_videos', 'v1'), { caption: 'mod' }));
      await assertFails(getDoc(doc(db(PENDING), 'jump_videos', 'v1')));
    });

    it('likes and saves: one per user, by the user, approved only', async () => {
      const like = (uid) => ({ video_id: 'v1', user_id: uid, created_at: serverTimestamp() });
      await assertSucceeds(setDoc(doc(db(BOB), 'jump_video_likes', `v1_${BOB}`), like(BOB)));
      await assertFails(setDoc(doc(db(BOB), 'jump_video_likes', `v1_${ALICE}`), like(ALICE)));
      await assertFails(setDoc(doc(db(BOB), 'jump_video_likes', 'random'), like(BOB)));
      await assertFails(setDoc(doc(db(PENDING), 'jump_video_likes', `v1_${PENDING}`), like(PENDING)));
      await assertFails(setDoc(doc(db(BOB), 'jump_video_likes', `nope_${BOB}`), { ...like(BOB), video_id: 'nope' }));
      await assertFails(deleteDoc(doc(db(ALICE), 'jump_video_likes', `v1_${BOB}`)));
      await assertSucceeds(deleteDoc(doc(db(BOB), 'jump_video_likes', `v1_${BOB}`)));
      await assertSucceeds(setDoc(doc(db(BOB), 'jump_video_saves', `v1_${BOB}`), like(BOB)));
      await assertFails(getDoc(doc(db(ALICE), 'jump_video_saves', `v1_${BOB}`)));
      await assertSucceeds(getDocs(query(collection(db(BOB), 'jump_video_saves'), where('user_id', '==', BOB))));
    });

    it('comments: added by the Worker, deleted by the author or an admin', async () => {
      await assertFails(setDoc(doc(db(BOB), 'jump_video_comments', 'c2'), { id: 'c2', video_id: 'v1', user_id: BOB, text: 'x', created_at: serverTimestamp() }));
      await assertFails(deleteDoc(doc(db(ALICE), 'jump_video_comments', 'c1')));
      await assertSucceeds(deleteDoc(doc(db(ADMIN), 'jump_video_comments', 'c1')));
    });
  });

  describe('moderation', () => {
    const report = (uid, extra = {}) => ({
      reporter_id: uid, target_type: 'video', target_id: 'v1', target_user_id: ALICE, reason: 'spam',
      details: null, context: {}, status: 'open', created_at: serverTimestamp(), reviewed_by: null, reviewed_at: null, action: null, ...extra,
    });

    it('reports: filed open by the reporter, resolved by admins', async () => {
      await assertSucceeds(setDoc(doc(db(BOB), 'reports', 'r1'), report(BOB)));
      await assertFails(setDoc(doc(db(BOB), 'reports', 'r2'), report(ALICE)));
      await assertFails(setDoc(doc(db(BOB), 'reports', 'r3'), report(BOB, { status: 'actioned' })));
      await assertFails(setDoc(doc(db(BOB), 'reports', 'r4'), report(BOB, { reason: 'boring' })));
      await assertSucceeds(getDoc(doc(db(BOB), 'reports', 'r1')));
      await assertFails(getDoc(doc(db(ALICE), 'reports', 'r1')));
      await assertFails(updateDoc(doc(db(BOB), 'reports', 'r1'), { status: 'dismissed' }));
      await assertSucceeds(updateDoc(doc(db(ADMIN), 'reports', 'r1'), { status: 'dismissed', reviewed_by: ADMIN, reviewed_at: serverTimestamp(), action: 'ok' }));
    });

    it('blocks are private to the blocker', async () => {
      const block = { blocker_id: BOB, blocked_id: ALICE, created_at: serverTimestamp() };
      await assertSucceeds(setDoc(doc(db(BOB), 'user_blocks', `${BOB}_${ALICE}`), block));
      await assertFails(setDoc(doc(db(BOB), 'user_blocks', `${BOB}_${BOB}`), { ...block, blocked_id: BOB }));
      await assertFails(setDoc(doc(db(ALICE), 'user_blocks', `${BOB}_${ALICE}`), block));
      await assertFails(getDoc(doc(db(ALICE), 'user_blocks', `${BOB}_${ALICE}`)));
      await assertSucceeds(deleteDoc(doc(db(BOB), 'user_blocks', `${BOB}_${ALICE}`)));
    });

    it('audit log and invitations are admin-only', async () => {
      const entry = { id: 'a1', admin_user_id: ALICE, action: 'X', target_user_id: null, details: '', created_at: serverTimestamp() };
      await assertFails(setDoc(doc(db(ALICE), 'audit_log', 'a1'), entry));
      await assertSucceeds(setDoc(doc(db(ADMIN), 'audit_log', 'a1'), { ...entry, admin_user_id: ADMIN }));
      await assertFails(getDocs(collection(db(ALICE), 'audit_log')));
      await assertFails(setDoc(doc(db(ALICE), 'invitations', 'i1'), { id: 'i1', email: 'x@y.z', invited_by: ALICE, used_at: null, created_at: serverTimestamp() }));
      await assertSucceeds(setDoc(doc(db(ADMIN), 'invitations', 'i1'), { id: 'i1', email: 'x@y.z', invited_by: ADMIN, used_at: null, created_at: serverTimestamp() }));
    });

    it('push tokens: Worker writes, the owner reads and forgets', async () => {
      await assertFails(setDoc(doc(db(ALICE), 'push_tokens', 't2'), { token: 'x', user_id: ALICE }));
      await assertFails(getDoc(doc(db(BOB), 'push_tokens', 't1')));
      await assertSucceeds(getDoc(doc(db(ALICE), 'push_tokens', 't1')));
      await assertSucceeds(deleteDoc(doc(db(ALICE), 'push_tokens', 't1')));
    });
  });

  describe('community', () => {
    it('approved users post as themselves; author or admin deletes', async () => {
      const post = (uid) => ({ id: 'sp1', spot_id: 'a1', user_id: uid, display_name: uid, text: 'hey', photo: '', created_at: serverTimestamp() });
      await assertFails(setDoc(doc(db(PENDING), 'spot_posts', 'sp1'), post(PENDING)));
      await assertFails(setDoc(doc(db(BOB), 'spot_posts', 'sp1'), post(ALICE)));
      await assertSucceeds(setDoc(doc(db(BOB), 'spot_posts', 'sp1'), post(BOB)));
      await assertFails(deleteDoc(doc(db(ALICE), 'spot_posts', 'sp1')));
      await assertSucceeds(deleteDoc(doc(db(ADMIN), 'spot_posts', 'sp1')));
      const meetup = { id: 'm1', spot_id: 'a1', spot_name: 'A', user_id: BOB, display_name: 'bob', meetup_at: Timestamp.now(), note: '', created_at: serverTimestamp() };
      await assertSucceeds(setDoc(doc(db(BOB), 'meetups', 'm1'), meetup));
      await assertFails(deleteDoc(doc(db(ALICE), 'meetups', 'm1')));
      await assertSucceeds(deleteDoc(doc(db(BOB), 'meetups', 'm1')));
    });
  });
});
