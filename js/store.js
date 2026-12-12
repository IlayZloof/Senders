/**
 * Senders data layer. Cloud = Firebase Auth + Firestore (js/firebase.js, firestore.rules), media on
 * Cloudflare R2 through the Worker (/api/media/upload, /media/*), privileged actions through the
 * Worker's /api/* (server/). Without a Firebase config (local dev, __MISSING_ placeholders) the app
 * runs in local mode on localStorage, as before. Field names stay snake_case like the old Supabase
 * tables; Firestore Timestamps are turned into ISO strings on read (fromDoc).
 */
import {
  GoogleAuthProvider,
  OAuthProvider,
  confirmPasswordReset,
  createUserWithEmailAndPassword,
  getRedirectResult,
  onAuthStateChanged,
  reauthenticateWithCredential,
  reauthenticateWithPopup,
  revokeAccessToken,
  sendPasswordResetEmail,
  signInWithCredential,
  signInWithEmailAndPassword,
  signInWithPopup,
  signInWithRedirect,
  signOut as firebaseSignOut,
  updatePassword as firebaseUpdatePassword,
  updateProfile as firebaseUpdateProfile,
} from 'firebase/auth';
import {
  Timestamp,
  collection,
  deleteDoc,
  doc,
  documentId,
  getDoc,
  getDocs,
  limit as qLimit,
  orderBy,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch,
} from 'firebase/firestore';
import seedSpots from '../data/seed-spots.json';
import deletedSpotIdsSeed from '../data/deleted-spots.json';
import { normalizeRocks, RETIRED_MEDIA_SRCS } from './spots-util.js';
import {
  hiddenSpotIdSet, filterBySpotVisibility, liveDisplayName, liveSpotName, applyLiveNames,
  videoContentType, validateVideoFile, uploadErrorMessage, MAX_VIDEO_BYTES, VIDEO_ERR, clearWebmAlphaFlag,
  withoutBlockedUsers, buildReportRow, isGenericDisplayName,
} from './data-guards.js';

import { reportMissingSchema } from './missing-feature.js';
import { isOwnerEmail, isVerifiedOwner } from './owners.js';
import { STRINGS, readLang, t } from './i18n.js';
import { apiUrl, isNative, nativePlatform, publicUrl } from './native/platform.js';
import { configured, firebaseAuth, firebaseDb, readFirebaseConfig, waitForAuthReady } from './firebase.js';

const ADMIN_EMAILS = (
  configured(import.meta.env.VITE_ADMIN_EMAIL) || 'ilay.zloof@gmail.com'
)
  .split(',')
  .map((email) => email.trim().toLowerCase())
  .filter(Boolean);
const hasCloud = Boolean(readFirebaseConfig());
/** Firebase Auth / Firestore of this build's project (null in local mode). */
const auth = hasCloud ? firebaseAuth() : null;
const db = hasCloud ? firebaseDb() : null;

function isAdminEmail(email) {
  return ADMIN_EMAILS.includes((email || '').toLowerCase());
}

/** Firestore Timestamp (anywhere in a value) -> ISO string, so the UI keeps getting strings. */
function plain(value) {
  if (value instanceof Timestamp) return value.toDate().toISOString();
  if (Array.isArray(value)) return value.map(plain);
  if (value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, plain(v)]));
  }
  return value;
}

/** Document snapshot -> plain row { id, ...fields } (null when missing). */
function fromDoc(snap) {
  if (!snap?.exists()) return null;
  return { id: snap.id, ...plain(snap.data()) };
}

function rowsOf(qs) {
  return qs.docs.map(fromDoc).filter(Boolean);
}

const byNewest = (field = 'created_at') => (a, b) => new Date(b[field] || 0) - new Date(a[field] || 0);

/** Run `fn(chunk)` over chunks of 30 (Firestore `in` limit) and concatenate the rows. */
async function inChunks(values, fn) {
  const list = [...new Set((values || []).filter(Boolean).map(String))];
  const out = [];
  for (let i = 0; i < list.length; i += 30) out.push(...(await fn(list.slice(i, i + 30))));
  return out;
}

const CLOUD_DOWN_KEY = 'sendit_cloud_down';
/**
 * A single failed fetch (flaky mobile network, request aborted by navigation,
 * Safari "Load failed") used to flip the whole tab into offline/local mode
 * forever: getSession() then ignored the real Supabase login and every gated
 * page bounced to login. The flag now expires quickly and is cleared as soon as
 * Supabase answers again.
 */
const CLOUD_DOWN_TTL_MS = 30_000;

function markCloudUnreachable() {
  try {
    sessionStorage.setItem(CLOUD_DOWN_KEY, String(Date.now()));
  } catch {
    /* ignore quota / private mode */
  }
}

function clearCloudUnreachable() {
  try {
    sessionStorage.removeItem(CLOUD_DOWN_KEY);
  } catch {
    /* ignore */
  }
}

function isCloudUnreachable() {
  try {
    const raw = sessionStorage.getItem(CLOUD_DOWN_KEY);
    if (!raw) return false;
    const at = Number(raw);
    // Legacy value '1' (no timestamp) or expired -> treat as reachable again.
    if (!Number.isFinite(at) || at < 1e12 || Date.now() - at > CLOUD_DOWN_TTL_MS) {
      sessionStorage.removeItem(CLOUD_DOWN_KEY);
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function useCloud() {
  return hasCloud && !isCloudUnreachable();
}

function isNetworkFetchError(err) {
  if (!err) return false;
  const name = String(err.name || '');
  const code = String(err.code || '');
  const msg = String(err.message || err.error_description || err.details || '').toLowerCase();
  const causeMsg = String(err.cause?.message || '').toLowerCase();
  if (code === 'auth/network-request-failed' || code === 'unavailable' || code === 'network') return true;
  if (msg.includes('client is offline')) return true;
  if (err.status === 0) return true;
  if (name === 'TypeError' && (msg.includes('fetch') || msg.includes('network'))) return true;
  return (
    msg.includes('failed to fetch') ||
    msg.includes('networkerror') ||
    msg.includes('network request failed') ||
    msg.includes('load failed') ||
    msg.includes('err_name_not_resolved') ||
    msg.includes('err_internet_disconnected') ||
    msg.includes('err_connection') ||
    causeMsg.includes('failed to fetch')
  );
}

const LS_SPOTS = 'sendit_spots';
const LS_PENDING = 'sendit_pending_spots';
const LS_NOTIFICATIONS = 'sendit_admin_notifications';
const LS_EXPERIENCES = 'sendit_experiences';
const LS_JUMPS = 'sendit_jumps';
const LS_USERS = 'sendit_users';
const LS_SESSION = 'sendit_session';
const LS_INVITATIONS = 'sendit_invitations';
const LS_AUDIT_LOG = 'sendit_audit_log';
const LS_FAVORITES = 'sendit_favorites';
const LS_SPOT_POSTS = 'sendit_spot_posts';
const LS_MEETUPS = 'sendit_meetups';
const LS_DELETED_SPOTS = 'sendit_deleted_spots';
const LS_DELETED_MEETUPS = 'sendit_deleted_meetups';
const LS_AVATARS = 'sendit_profile_avatars';
const LS_BIOS = 'sendit_profile_bios';
const PROFILE_BIO_MAX = 160;
const PROFILE_NAME_MAX = 40;

function read(key, fallback = []) {
  try {
    return JSON.parse(localStorage.getItem(key)) || fallback;
  } catch {
    return fallback;
  }
}

function write(key, data) {
  try {
    localStorage.setItem(key, JSON.stringify(data));
  } catch (err) {
    const quota = err?.name === 'QuotaExceededError' || err?.code === 22 || err?.code === 1014;
    if (quota) {
      throw new Error(t('err.storageFull'));
    }
    throw err;
  }
}

function uid() {
  return crypto.randomUUID();
}

/** True when this build talks to Firebase (false = local mode on localStorage). */
export function isCloudMode() {
  return hasCloud;
}

export function getAdminEmail() {
  return ADMIN_EMAILS[0] || '';
}

export function getAdminEmails() {
  return [...ADMIN_EMAILS];
}

function profileEmail(profile, authUser) {
  return (profile?.email || authUser?.email || '').toLowerCase();
}

function shouldBeAdmin(profile, authUser) {
  return profile?.is_admin === true || isAdminEmail(profileEmail(profile, authUser));
}

export function isAdmin(profile, authUser) {
  if (!profile) return false;
  return shouldBeAdmin(profile, authUser);
}

/** Status a new account gets: owners (VITE_ADMIN_EMAIL) are promoted by the Worker, everyone else waits. */
export function newAccountStatus(email) {
  return isAdminEmail(email) ? 'active' : 'pending';
}

export function hasApprovedAccess(profile, authUser) {
  // No profile = signed out. This used to fall through to the 'active'
  // default, so signed-out visitors on login.html got the app tab bar.
  if (!profile) return false;
  if (isAdmin(profile, authUser)) return true;
  return (profile?.status || 'active') === 'active';
}

export function isWaitingAccess(profile, authUser) {
  if (!profile) return false;
  if (isAdmin(profile, authUser)) return false;
  return profile.status === 'disabled' || profile.status === 'pending';
}

export async function canUseSite() {
  try {
    const session = await getSession();
    return Boolean(session && hasApprovedAccess(session.profile, session.user));
  } catch {
    return false;
  }
}

function syncLocalAdminFlags(users) {
  let changed = false;
  for (const user of users) {
    if (isAdminEmail(user.email) && !user.is_admin) {
      user.is_admin = true;
      changed = true;
    }
    if (!user.status) {
      user.status = 'active';
      changed = true;
    }
  }
  if (changed) write(LS_USERS, users);
  return changed;
}

function ensureLocalInvitations() {
  const invitations = read(LS_INVITATIONS, []);
  const missingAdminInvites = ADMIN_EMAILS.filter(
    (adminEmail) => !invitations.some((i) => (i.email || '').toLowerCase() === adminEmail)
  );
  for (const adminEmail of missingAdminInvites) {
    invitations.push({
      id: uid(),
      email: adminEmail,
      invited_by: null,
      used_at: null,
      created_at: new Date().toISOString(),
    });
  }
  if (missingAdminInvites.length) write(LS_INVITATIONS, invitations);
  return read(LS_INVITATIONS, []);
}

/** Admin only (rules): an open invitation for this email. */
export async function isEmailInvited(email) {
  const normalized = (email || '').toLowerCase();
  if (!normalized) return false;
  if (isAdminEmail(normalized)) return true;

  if (useCloud()) {
    try {
      const qs = await getDocs(query(collection(db, 'invitations'), where('email', '==', normalized)));
      return rowsOf(qs).some((i) => !i.used_at);
    } catch (err) {
      if (err?.code === 'permission-denied') return false;
      throw err;
    }
  }

  ensureLocalInvitations();
  return read(LS_INVITATIONS, []).some(
    (i) => (i.email || '').toLowerCase() === normalized && !i.used_at
  );
}

function markInvitationUsedLocal(email) {
  const normalized = (email || '').toLowerCase();
  const invitations = read(LS_INVITATIONS, []);
  let changed = false;
  for (const invite of invitations) {
    if ((invite.email || '').toLowerCase() === normalized && !invite.used_at) {
      invite.used_at = new Date().toISOString();
      changed = true;
    }
  }
  if (changed) write(LS_INVITATIONS, invitations);
}

async function touchLastLogin(userId) {
  invalidateSessionCache();
  const now = new Date().toISOString();
  if (useCloud()) {
    const email = auth?.currentUser?.email || null;
    try {
      await updateDoc(doc(db, 'accounts', userId), { last_login_at: serverTimestamp(), email });
    } catch (err) {
      if (err?.code !== 'not-found') return;
      await setDoc(doc(db, 'accounts', userId), { email, created_at: serverTimestamp(), last_login_at: serverTimestamp() }).catch(() => {});
    }
    return;
  }
  const users = read(LS_USERS);
  const user = users.find((u) => u.id === userId);
  if (user) {
    user.last_login_at = now;
    write(LS_USERS, users);
  }
}

async function logAudit(action, targetUserId, details = '') {
  const session = await getSession();
  if (!session || !isAdmin(session.profile, session.user)) return;

  const entry = {
    id: uid(),
    admin_user_id: session.profile.id || session.user.id,
    action,
    target_user_id: targetUserId || null,
    details,
    created_at: new Date().toISOString(),
  };

  if (useCloud()) {
    await setDoc(doc(db, 'audit_log', entry.id), { ...entry, created_at: serverTimestamp() }).catch(() => {});
    return;
  }

  const log = read(LS_AUDIT_LOG, []);
  log.unshift(entry);
  write(LS_AUDIT_LOG, log.slice(0, 200));
}

function authDisplayName(authUser, fallback) {
  const meta = authUser?.user_metadata || {};
  return (
    fallback ||
    meta.full_name ||
    meta.name ||
    meta.display_name ||
    (authUser?.email ? authUser.email.split('@')[0] : '') ||
    t('common.user')
  );
}

/**
 * profiles/{uid} for the signed-in user. A new account is created by the Worker
 * (/api/account/bootstrap: pending profile, invitation used, owners promoted); if the Worker can't be
 * reached the app creates the pending profile itself (rules allow exactly that). Owners whose
 * profile is not admin yet ask the Worker again (it checks OWNER_EMAILS + a verified email).
 */
async function ensureProfileForAuthUser(authUser, displayName) {
  let profile = await getProfile(authUser.id);
  const email = profileEmail(profile, authUser);

  if (!profile) {
    try {
      await callWorkerApi('/api/account/bootstrap', { display_name: authDisplayName(authUser, displayName) });
    } catch {
      /* Worker unreachable: create the pending profile directly below */
    }
    profile = await getProfile(authUser.id);
    if (!profile) {
      const newProfile = {
        id: authUser.id,
        display_name: authDisplayName(authUser, displayName).slice(0, PROFILE_NAME_MAX),
        bio: '',
        avatar_url: '',
        // Verified owners (js/owners.js, enforced by firestore.rules) start approved.
        status: isVerifiedOwner(auth?.currentUser) ? 'active' : 'pending',
        is_admin: false,
      };
      await setDoc(doc(db, 'profiles', authUser.id), { ...newProfile, created_at: serverTimestamp() });
      await setDoc(doc(db, 'accounts', authUser.id), {
        email: auth?.currentUser?.email || null,
        created_at: serverTimestamp(),
        last_login_at: serverTimestamp(),
      }).catch(() => {});
      profile = { ...newProfile, created_at: new Date().toISOString() };
    }
  }
  if (profile?.status === 'pending' && isVerifiedOwner(auth?.currentUser)) {
    // Owner still waiting (signed up before the auto-approval, or the Worker made it pending):
    // rules allow exactly pending -> active on the owner's own profile.
    try {
      await updateDoc(doc(db, 'profiles', authUser.id), { status: 'active' });
      profile = { ...profile, status: 'active' };
    } catch {
      /* rules refused (e.g. email not verified yet): stays on the waiting page */
    }
  } else if (profile && isAdminEmail(email) && (!profile.is_admin || profile.status !== 'active')) {
    try {
      await callWorkerApi('/api/account/bootstrap', {});
      profile = (await getProfile(authUser.id)) || profile;
    } catch {
      /* the UI still treats the owner email as admin; rules/Worker decide what is allowed */
    }
  }

  return profile;
}

/**
 * Waiting page re-check: an owner who just verified their email (or whose token predates it) gets a
 * fresh ID token, so the next getSession() can flip their pending profile to active (rules read
 * email_verified from the token). No-op for everyone else.
 */
export async function recheckApproval() {
  const user = auth?.currentUser;
  if (user && isOwnerEmail(user.email)) {
    try {
      if (!user.emailVerified) await user.reload();
      if (auth.currentUser?.emailVerified) await auth.currentUser.getIdToken(true);
    } catch {
      /* offline: try again on the next check */
    }
  }
  invalidateSessionCache();
}

// ─── Auth ───

function getLocalSession() {
  const session = read(LS_SESSION, null);
  if (!session) return null;
  const users = read(LS_USERS);
  syncLocalAdminFlags(users);
  const user = users.find((u) => u.id === session.userId);
  if (!user) return null;
  return { user, profile: withCachedAvatar(user) };
}




/** The Firebase user in the shape the pages use (Supabase-like: id, email, user_metadata). */
function authUserOf(user) {
  if (!user) return null;
  return {
    id: user.uid,
    email: user.email || '',
    aud: 'authenticated',
    role: 'authenticated',
    created_at: user.metadata?.creationTime ? new Date(user.metadata.creationTime).toISOString() : null,
    providers: (user.providerData || []).map((p) => p.providerId),
    user_metadata: {
      display_name: user.displayName || '',
      full_name: user.displayName || '',
      avatar_url: user.photoURL || '',
    },
  };
}

function sessionFromAuth(authUser, accessToken, profile) {
  const email = profileEmail(profile, authUser);
  return {
    user: authUser,
    accessToken,
    profile: profile
      ? { ...profile, email: profile.email || authUser.email }
      : {
          id: authUser.id,
          display_name: authUser.user_metadata?.display_name || t('common.user'),
          email: authUser.email,
          is_admin: isAdminEmail(email),
          status: newAccountStatus(email),
          created_at: authUser.created_at,
        },
  };
}

/**
 * getSession() is called several times per page load (nav gate, page script,
 * canUseSite() inside every data loader, admin checks…). Each call used to hit
 * Supabase for the profile row, so a single page made 3–5 sequential profile
 * round-trips before showing anything. Share one in-flight/just-resolved
 * result for a few seconds; any auth change or profile write invalidates it.
 */
const SESSION_MEMO_TTL_MS = 4000;
let sessionMemo = null; // { promise, at }

export function invalidateSessionCache() {
  sessionMemo = null;
}

const authListeners = new Set();
if (auth) {
  let first = true;
  try {
    onAuthStateChanged(auth, (user) => {
      if (!first) invalidateSessionCache();
      first = false;
      for (const fn of authListeners) {
        try {
          fn(user ? authUserOf(user) : null);
        } catch {
          /* a listener's problem */
        }
      }
    });
  } catch {
    /* ignore */
  }
}

/** Subscribe to sign-in / sign-out (login page). Returns an unsubscribe function. */
export function onAuthChange(fn) {
  authListeners.add(fn);
  return () => authListeners.delete(fn);
}

export function getSession() {
  const now = Date.now();
  if (sessionMemo && now - sessionMemo.at < SESSION_MEMO_TTL_MS) {
    return sessionMemo.promise;
  }
  const promise = getSessionUncached();
  const memo = { promise, at: now };
  sessionMemo = memo;
  promise.then(
    () => {
      if (sessionMemo === memo) memo.at = Date.now();
    },
    () => {
      if (sessionMemo === memo) sessionMemo = null;
    }
  );
  return promise;
}

async function getSessionUncached() {
  if (useCloud()) {
    try {
      const user = await waitForAuthReady();
      if (user) {
        const authUser = authUserOf(user);
        const [profile, accessToken] = await Promise.all([ensureProfileForAuthUser(authUser), user.getIdToken()]);
        clearCloudUnreachable();
        return sessionFromAuth(authUser, accessToken, profile);
      }
    } catch (err) {
      if (!isNetworkFetchError(err)) throw err;
      markCloudUnreachable();
    }
  }

  // Local guest profile must not look like a cloud login while Firebase is live
  // (nav avatar vs publish token). Only use it offline / without Firebase.
  if (!hasCloud || isCloudUnreachable()) {
    return getLocalSession();
  }
  return null;
}

const AUTH_REDIRECT_KEY = 'senders_auth_redirect';

function isSafeAppPath(path) {
  const raw = String(path || '').trim();
  if (!raw) return false;
  if (raw.startsWith('//') || raw.includes('://') || raw.includes('..')) return false;
  // Backslashes / control chars can be normalised by browsers into //host
  if (/[\\\u0000-\u001f]/.test(raw)) return false;
  if (/^[a-z][a-z0-9+.-]*:/i.test(raw)) return false; // javascript:, data:, etc.
  return true;
}

/** Pages that must never be used as a post-login redirect target (prevents login loops). */
const AUTH_PAGES = new Set(['login.html', 'waiting.html']);

/** Normalised page file name ("login", "/login.html?x" -> "login.html"). */
export function pageFileOf(path) {
  const raw = String(path || '').trim().replace(/[?#].*$/, '').replace(/\/+$/, '');
  let file = (raw.split('/').pop() || '').toLowerCase();
  if (!file || file === 'index' || file === 'index.html') return 'index.html';
  if (!file.endsWith('.html')) file = `${file}.html`;
  return file;
}

export function isAuthPagePath(path) {
  return AUTH_PAGES.has(pageFileOf(path));
}

function withHtmlPage(path) {
  const raw = String(path || '').trim().replace(/^\/+/, '');
  if (raw === 'edit-profile' || raw.startsWith('edit-profile?') || raw.startsWith('edit-profile#')) {
    return raw.replace(/^edit-profile/, 'edit-profile.html');
  }
  return raw;
}

/**
 * Returns a safe same-origin relative path (no leading slash), or `fallback`.
 * Rejects absolute/cross-origin URLs, protocol-relative paths, and the
 * login/waiting pages themselves (a redirect back to login is what caused loops).
 */
export function safeAppPath(path, fallback = 'index.html') {
  const raw = String(path || '').trim();
  if (!raw) return fallback;
  let next;
  if (/^https?:\/\//i.test(raw)) {
    try {
      const url = new URL(raw);
      if (url.origin !== window.location.origin) return fallback;
      next = withHtmlPage(`${url.pathname}${url.search}${url.hash}`);
    } catch {
      return fallback;
    }
  } else {
    if (raw.startsWith('//')) return fallback;
    next = withHtmlPage(raw);
  }
  if (!isSafeAppPath(next)) return fallback;
  if (isAuthPagePath(next)) return fallback;
  return next;
}

/**
 * Build the login URL exactly once. `next` defaults to the current page
 * (pathname + search only, never hash/origin). If the current page is already
 * login/waiting, no redirect param is added, so URLs can never nest.
 */
export function buildLoginUrl(next) {
  const target = next == null
    ? `${window.location.pathname}${window.location.search}`
    : String(next);
  const safe = safeAppPath(target, '');
  if (!safe || safe === 'index.html') return '/login.html';
  return `/login.html?${new URLSearchParams({ redirect: safe })}`;
}

export function rememberAuthRedirect(path) {
  try {
    sessionStorage.setItem(AUTH_REDIRECT_KEY, safeAppPath(path, 'index.html'));
  } catch {
    /* private mode */
  }
}

export function consumeAuthRedirect(fallback = 'index.html') {
  try {
    const stored = sessionStorage.getItem(AUTH_REDIRECT_KEY);
    sessionStorage.removeItem(AUTH_REDIRECT_KEY);
    if (stored) return safeAppPath(stored, fallback);
  } catch {
    /* private mode */
  }
  return safeAppPath(fallback, 'index.html');
}

/** Where web sign-in returns (Google/Apple redirect fallback, password-reset continue URL). */
export function authCallbackUrl() {
  return `${window.location.origin}/login.html`;
}

/** Native Google/Apple sign-in module (iOS/Android app only; never loaded on the website). */
function loadNativeAuth() {
  return import('./native/auth.js');
}

/** Whether the Google button should show: always on the web, in the app only when configured. */
export async function googleSignInAvailable() {
  if (!hasCloud) return false;
  if (!isNative()) return true;
  try {
    return Boolean((await loadNativeAuth()).nativeGoogleConfig());
  } catch {
    return false;
  }
}

/**
 * Whether "Sign in with Apple" should show: in the iOS app always (App Store guideline 4.8, the app
 * offers Google); on the website only when VITE_APPLE_WEB_ENABLED=true (needs the Apple provider +
 * Services ID in Firebase Auth, docs/native-apps.md); never in the Android app.
 */
export function appleSignInAvailable() {
  if (!hasCloud) return false;
  if (isNative()) return nativePlatform() === 'ios';
  return String(import.meta.env.VITE_APPLE_WEB_ENABLED || '') === 'true';
}

async function afterIdTokenSignIn(user) {
  if (!user) return;
  invalidateSessionCache();
  try {
    await touchLastLogin(user.uid || user.id);
  } catch {
    /* best effort */
  }
}

/** Website: popup first; blocked popups (Safari, in-app browsers) fall back to a full-page redirect. */
async function webProviderSignIn(provider, redirectPath) {
  rememberAuthRedirect(redirectPath);
  try {
    const cred = await signInWithPopup(auth, provider);
    await afterIdTokenSignIn(cred.user);
    return { native: false, signedIn: true, user: authUserOf(cred.user) };
  } catch (err) {
    const code = String(err?.code || '');
    if (code === 'auth/popup-blocked' || code === 'auth/operation-not-supported-in-this-environment' || code === 'auth/web-storage-unsupported') {
      await signInWithRedirect(auth, provider);
      return { native: false, redirected: true };
    }
    if (code === 'auth/popup-closed-by-user' || code === 'auth/cancelled-popup-request') {
      throw Object.assign(new Error('native_cancelled'), { code: 'native_cancelled', cause: err });
    }
    throw err;
  }
}

/** Login page: finish a redirect sign-in (fallback path). Resolves to true when one completed. */
export async function completeRedirectSignIn() {
  if (!auth || isNative()) return false;
  try {
    const result = await getRedirectResult(auth);
    if (!result?.user) return false;
    await afterIdTokenSignIn(result.user);
    return true;
  } catch {
    return false;
  }
}

export async function signInWithGoogle(redirectPath = 'index.html') {
  if (!hasCloud) {
    throw new Error(t('err.googleNeedsServer'));
  }

  if (isNative()) {
    // In the app: OS account picker -> Google ID token -> Firebase credential (like Freestyle).
    const { googleCredential } = await loadNativeAuth();
    const cred = await signInWithCredential(auth, await googleCredential());
    await afterIdTokenSignIn(cred.user);
    return { native: true, user: authUserOf(cred.user) };
  }

  const provider = new GoogleAuthProvider();
  provider.setCustomParameters({ prompt: 'select_account' });
  return webProviderSignIn(provider, redirectPath);
}

export async function signInWithApple(redirectPath = 'index.html') {
  if (!hasCloud) {
    throw new Error(t('err.appleNeedsServer'));
  }
  if (isNative()) {
    const { appleCredential } = await loadNativeAuth();
    const signIn = await appleCredential();
    const cred = await signInWithCredential(auth, signIn.credential);
    const user = authUserOf(cred.user);
    // Apple gives the name only on the first sign-in; keep it if the profile has a generated name.
    if (signIn.name) {
      try {
        await firebaseUpdateProfile(cred.user, { displayName: signIn.name.slice(0, PROFILE_NAME_MAX) }).catch(() => {});
        const profile = await ensureProfileForAuthUser(user, signIn.name);
        const generated = !profile?.display_name
          || isGenericDisplayName(profile.display_name)
          || profile.display_name === String(user.email || '').split('@')[0];
        if (generated) {
          await updateDoc(doc(db, 'profiles', user.id), { display_name: signIn.name.slice(0, PROFILE_NAME_MAX) });
        }
      } catch {
        /* keep the generated name */
      }
    }
    await afterIdTokenSignIn(cred.user);
    return { native: true, user };
  }
  const provider = new OAuthProvider('apple.com');
  provider.addScope('email');
  provider.addScope('name');
  return webProviderSignIn(provider, redirectPath);
}

function signUpLocal(normalizedEmail, password, displayName) {
  const isAdminUser = isAdminEmail(normalizedEmail);
  const users = read(LS_USERS);
  if (users.some((u) => u.email === normalizedEmail)) {
    throw new Error(t('err.emailInUse'));
  }

  const user = {
    id: uid(),
    email: normalizedEmail,
    display_name: displayName,
    password,
    is_admin: isAdminUser,
    status: newAccountStatus(normalizedEmail),
    created_at: new Date().toISOString(),
    last_login_at: new Date().toISOString(),
  };
  users.push(user);
  write(LS_USERS, users);
  markInvitationUsedLocal(normalizedEmail);
  write(LS_SESSION, { userId: user.id });
  return { user, session: { userId: user.id } };
}

function signInLocal(normalizedEmail, password, { fromCloudFallback = false } = {}) {
  const users = read(LS_USERS);
  const user = users.find((u) => u.email === normalizedEmail && u.password === password);
  if (!user) {
    if (fromCloudFallback) {
      throw new Error(t('err.serverUnreachableSignup'));
    }
    throw new Error(t('err.badCredentials'));
  }
  if (isAdminEmail(normalizedEmail)) user.is_admin = true;
  user.last_login_at = new Date().toISOString();
  write(LS_USERS, users);
  write(LS_SESSION, { userId: user.id });
  return { user };
}

export async function signUp(email, password, displayName) {
  invalidateSessionCache();
  const normalizedEmail = String(email || '').trim().toLowerCase();

  if (useCloud()) {
    try {
      const cred = await createUserWithEmailAndPassword(auth, normalizedEmail, password);
      const name = String(displayName || '').trim().slice(0, PROFILE_NAME_MAX);
      if (name) await firebaseUpdateProfile(cred.user, { displayName: name }).catch(() => {});
      // Pending profile + account (Worker bootstrap, or directly); status/admin are never the client's.
      const authUser = authUserOf(cred.user);
      await ensureProfileForAuthUser(authUser, name);
      await touchLastLogin(cred.user.uid);
      // Firebase signs the new user in right away: there is a session (no confirm-email step).
      return { user: authUser, session: { userId: cred.user.uid } };
    } catch (err) {
      if (isNetworkFetchError(err)) {
        markCloudUnreachable();
        return signUpLocal(normalizedEmail, password, displayName);
      }
      if (err?.code === 'auth/email-already-in-use') {
        throw Object.assign(new Error(t('err.emailInUse')), {
          code: 'user_already_exists',
          cause: err,
        });
      }
      throw err;
    }
  }

  return signUpLocal(normalizedEmail, password, displayName);
}

export async function signIn(email, password) {
  invalidateSessionCache();
  const normalizedEmail = String(email || '').trim().toLowerCase();

  if (useCloud()) {
    try {
      const cred = await signInWithEmailAndPassword(auth, normalizedEmail, password);
      await touchLastLogin(cred.user.uid);
      return { user: authUserOf(cred.user), session: { userId: cred.user.uid } };
    } catch (err) {
      if (isNetworkFetchError(err)) {
        markCloudUnreachable();
        return signInLocal(normalizedEmail, password, { fromCloudFallback: true });
      }
      throw err;
    }
  }

  return signInLocal(normalizedEmail, password);
}

export async function signOut() {
  invalidateSessionCache();
  if (isNative()) {
    try {
      const { nativeSignOut } = await loadNativeAuth();
      if (String(import.meta.env.VITE_PUSH_ENABLED || '') === 'true') {
        const push = await import('./native/push.js');
        await push.unregisterPushToken(forgetPushToken).catch(() => {});
      }
      await nativeSignOut();
    } catch {
      /* native session cleanup is best effort */
    }
  }
  if (auth) {
    try {
      await firebaseSignOut(auth);
    } catch (err) {
      if (!isNetworkFetchError(err)) throw err;
      markCloudUnreachable();
    }
  }
  localStorage.removeItem(LS_SESSION);
  invalidateSessionCache();
}

/** Sign-out: delete this device's push_tokens doc (id = sha256 of the registered token; owner-only rule). */
async function forgetPushToken(token) {
  if (!db || !token || !auth?.currentUser) return;
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(token)));
  const id = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
  await deleteDoc(doc(db, 'push_tokens', id)).catch(() => {});
}

// ---- Report & block (migration 025, docs/native-apps.md "Moderation") ----

let blockedMemo = null; // { userId, at, promise }
const BLOCKED_TTL_MS = 30_000;

async function currentCloudUserId() {
  if (!useCloud()) return '';
  try {
    return (await waitForAuthReady())?.uid || '';
  } catch {
    return '';
  }
}

/** Set of user ids the signed-in viewer blocked (empty when signed out). */
export async function getBlockedUserIds() {
  const userId = await currentCloudUserId();
  if (!userId) return new Set();
  if (blockedMemo && blockedMemo.userId === userId && Date.now() - blockedMemo.at < BLOCKED_TTL_MS) {
    return blockedMemo.promise;
  }
  const promise = (async () => {
    try {
      const qs = await getDocs(query(collection(db, 'user_blocks'), where('blocker_id', '==', userId)));
      return new Set(rowsOf(qs).map((r) => String(r.blocked_id)));
    } catch {
      return new Set();
    }
  })();
  blockedMemo = { userId, at: Date.now(), promise };
  return promise;
}

export async function isUserBlocked(userId) {
  if (!userId) return false;
  return (await getBlockedUserIds()).has(String(userId));
}

export async function blockUser(userId) {
  const me = await currentCloudUserId();
  if (!me) throw Object.assign(new Error('unauthenticated'), { code: 'unauthenticated' });
  if (!userId || String(userId) === me) throw new Error('bad_target');
  await setDoc(doc(db, 'user_blocks', `${me}_${userId}`), { blocker_id: me, blocked_id: String(userId), created_at: serverTimestamp() });
  blockedMemo = null;
}

export async function unblockUser(userId) {
  const me = await currentCloudUserId();
  if (!me) throw Object.assign(new Error('unauthenticated'), { code: 'unauthenticated' });
  await deleteDoc(doc(db, 'user_blocks', `${me}_${userId}`));
  blockedMemo = null;
}

/**
 * Report content or a user to the moderators. Re-reporting something you already reported (still
 * open) counts as success. Returns { reported: true, duplicate }.
 */
export async function reportContent(input) {
  const row = buildReportRow(input);
  const me = await currentCloudUserId();
  if (!me) throw Object.assign(new Error('unauthenticated'), { code: 'unauthenticated' });
  const reports = collection(db, 'reports');
  const open = await getDocs(query(reports,
    where('reporter_id', '==', me),
    where('target_type', '==', row.target_type),
    where('target_id', '==', row.target_id),
    where('status', '==', 'open'))).catch(() => null);
  if (open && !open.empty) return { reported: true, duplicate: true };
  await setDoc(doc(reports), {
    ...row,
    reporter_id: me,
    status: 'open',
    created_at: serverTimestamp(),
    reviewed_by: null,
    reviewed_at: null,
    action: null,
  });
  return { reported: true, duplicate: false };
}

/** Admin: reports by status (default open), newest first. */
export async function getReports({ status = 'open', limit = 100 } = {}) {
  if (!useCloud()) return [];
  const base = collection(db, 'reports');
  const qs = await getDocs(status ? query(base, where('status', '==', status)) : query(base, orderBy('created_at', 'desc'), qLimit(limit)));
  const rows = rowsOf(qs).sort(byNewest()).slice(0, limit);
  const profiles = await fetchProfilesById(rows.flatMap((r) => [r.reporter_id, r.target_user_id]));
  return rows.map((r) => ({
    ...r,
    reporterName: liveDisplayName(profiles[r.reporter_id], ''),
    targetUserName: r.target_user_id ? liveDisplayName(profiles[r.target_user_id], '') : '',
  }));
}

/** Admin: close a report (status 'actioned' | 'dismissed'). */
export async function resolveReport(reportId, status, action = '') {
  if (!['actioned', 'dismissed'].includes(status)) throw new Error('bad_status');
  const me = await currentCloudUserId();
  await updateDoc(doc(db, 'reports', String(reportId)), {
    status,
    reviewed_by: me || null,
    reviewed_at: serverTimestamp(),
    action: String(action || '').slice(0, 200) || null,
  });
}

/** Owner or admin: delete a reel comment (rules). */
export async function deleteJumpVideoComment(commentId) {
  const ref = doc(db, 'jump_video_comments', String(commentId));
  const existed = (await getDoc(ref).catch(() => null))?.exists() ?? true;
  await deleteDoc(ref);
  return { deleted: existed };
}

/** Owner or admin: delete a community spot post (rules). */
export async function deleteSpotPost(postId) {
  const ref = doc(db, 'spot_posts', String(postId));
  const existed = (await getDoc(ref).catch(() => null))?.exists() ?? true;
  await deleteDoc(ref);
  return { deleted: existed };
}

/** Current Firebase ID token, or '' (for the Worker's authenticated /api/* endpoints). */
export async function getAccessToken() {
  if (!auth) return '';
  try {
    const user = await waitForAuthReady();
    return user ? await user.getIdToken() : '';
  } catch {
    return '';
  }
}

/** POST to an authenticated Worker endpoint; throws Error with .code from the JSON answer. */
export async function callWorkerApi(path, body = {}) {
  const token = await getAccessToken();
  if (!token) throw Object.assign(new Error('unauthenticated'), { code: 'unauthenticated' });
  let res;
  try {
    res = await fetch(apiUrl(path), {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    });
  } catch (err) {
    throw Object.assign(new Error('network'), { code: 'network', cause: err });
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const code = data?.error || `http_${res.status}`;
    throw Object.assign(new Error(code), { code, status: res.status });
  }
  return data;
}

/** Local keys that belong to the signed-in person (cleared after account deletion). */
const PERSONAL_LOCAL_KEYS = [LS_SESSION, LS_FAVORITES, LS_AVATARS, LS_BIOS, 'senders_auth_redirect'];

/**
 * Permanently delete the signed-in account (docs/native-apps.md "Account deletion"). Like Freestyle:
 * Apple accounts sign in with Apple once more and the fresh authorization code revokes the Apple
 * token (App Store 5.1.1(v)); then the Worker deletes the R2 files, every Firestore document and the
 * Auth user; then the local session is dropped.
 */
export async function deleteMyAccount() {
  if (!hasCloud) throw Object.assign(new Error('no_cloud'), { code: 'no_cloud' });
  const current = await waitForAuthReady();
  if (!current) throw Object.assign(new Error('unauthenticated'), { code: 'unauthenticated' });
  const apple = current.providerData.some((p) => p.providerId === 'apple.com');
  if (apple) {
    try {
      let appleToken = null;
      if (isNative()) {
        const { appleCredential } = await loadNativeAuth();
        const signIn = await appleCredential();
        await reauthenticateWithCredential(current, signIn.credential);
        appleToken = signIn.authorizationCode;
      } else {
        const result = await reauthenticateWithPopup(current, new OAuthProvider('apple.com'));
        appleToken = OAuthProvider.credentialFromResult(result)?.accessToken || null;
      }
      if (appleToken) await revokeAccessToken(auth, appleToken);
    } catch (err) {
      if (String(err?.code || '') === 'native_cancelled' || /cancel|closed/i.test(String(err?.code || err?.message || ''))) {
        throw Object.assign(new Error('cancelled'), { code: 'cancelled', cause: err });
      }
      console.warn('[account-delete] Apple token revocation failed', err?.code || err?.message);
    }
  }
  const result = await callWorkerApi('/api/account/delete', { confirm: 'DELETE' });
  if (isNative()) {
    try {
      const { nativeSignOut } = await loadNativeAuth();
      await nativeSignOut();
    } catch {
      /* best effort */
    }
  }
  try {
    await firebaseSignOut(auth);
  } catch {
    /* the user is gone server-side; local cleanup below */
  }
  for (const key of PERSONAL_LOCAL_KEYS) {
    try {
      localStorage.removeItem(key);
      sessionStorage.removeItem(key);
    } catch {
      /* ignore */
    }
  }
  invalidateSessionCache();
  return result;
}

export async function requestPasswordReset(email) {
  const normalizedEmail = (email || '').toLowerCase().trim();
  if (!normalizedEmail) throw new Error(t('err.enterEmail'));

  if (useCloud()) {
    try {
      await sendPasswordResetEmail(auth, normalizedEmail, { url: publicUrl('/login.html') });
    } catch (err) {
      const code = String(err?.code || '');
      // Never reveal whether an account exists.
      if (code === 'auth/user-not-found') return { sent: true };
      // The continue URL's domain is not authorized in Firebase Auth yet: send without it.
      if (code === 'auth/unauthorized-continue-uri' || code === 'auth/invalid-continue-uri') {
        await sendPasswordResetEmail(auth, normalizedEmail);
        return { sent: true };
      }
      throw err;
    }
    return { sent: true };
  }

  return { local: true };
}

/**
 * Set a new password: from a reset link (login.html?mode=resetPassword&oobCode=..., when the Firebase
 * email action URL points at login.html) or for the signed-in user.
 */
export async function updatePassword(password, oobCode = '') {
  if (!password || String(password).length < 6) {
    throw new Error(t('err.passwordShort'));
  }

  if (useCloud()) {
    if (oobCode) {
      await confirmPasswordReset(auth, oobCode, password);
      return { reset: true };
    }
    const user = await waitForAuthReady();
    if (!user) throw Object.assign(new Error('auth session missing'), { code: 'auth/no-session' });
    await firebaseUpdatePassword(user, password);
    return { updated: true };
  }

  throw new Error(t('err.resetNeedsServer'));
}

export async function resetLocalPassword(email, newPassword) {
  if (useCloud()) {
    throw new Error(t('err.resetViaEmail'));
  }

  const normalizedEmail = (email || '').toLowerCase().trim();
  if (!normalizedEmail) throw new Error(t('err.enterEmail'));
  if (!newPassword || String(newPassword).length < 6) {
    throw new Error(t('err.passwordShort'));
  }

  const users = read(LS_USERS);
  const user = users.find((u) => u.email === normalizedEmail);
  if (user) {
    user.password = newPassword;
    write(LS_USERS, users);
  }

  return { updated: Boolean(user) };
}

function readAvatarCache() {
  const map = read(LS_AVATARS, {});
  return map && typeof map === 'object' ? map : {};
}

function cachedAvatarUrl(userId) {
  if (!userId) return '';
  return String(readAvatarCache()[userId] || '');
}

function writeAvatarCache(userId, url) {
  if (!userId) return;
  const map = readAvatarCache();
  if (url) map[userId] = url;
  else delete map[userId];
  write(LS_AVATARS, map);
}

function cachedBio(userId) {
  if (!userId) return '';
  const map = read(LS_BIOS, {});
  return String(map?.[userId] || '');
}

function writeBioCache(userId, bio) {
  if (!userId) return;
  const map = read(LS_BIOS, {});
  const text = String(bio || '').trim().slice(0, PROFILE_BIO_MAX);
  if (text) map[userId] = text;
  else delete map[userId];
  write(LS_BIOS, map);
}

function withCachedAvatar(profile) {
  if (!profile) return profile;
  const fromRow = profilePhotoFromRow(profile);
  const cached = cachedAvatarUrl(profile.id);
  const bio = String(profile.bio || '').trim() || cachedBio(profile.id);
  if (cached || fromRow || bio) {
    return {
      ...profile,
      avatar_url: cached || fromRow,
      ...(bio ? { bio } : {}),
    };
  }
  return profile;
}

export async function getProfile(userId) {
  if (!userId) return null;
  if (useCloud()) {
    const snap = await getDoc(doc(db, 'profiles', String(userId)));
    return withCachedAvatar(fromDoc(snap));
  }
  const users = read(LS_USERS);
  return withCachedAvatar(users.find((u) => u.id === userId) || null);
}

/** data: URL -> Blob (the avatar cropper hands over a data URL). */
function dataUrlToBlob(dataUrl) {
  const [head, body] = String(dataUrl).split(',');
  const type = /data:([^;]+)/.exec(head)?.[1] || 'image/jpeg';
  const bin = atob(body || '');
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type });
}

/** PUT a file to the Worker's R2 upload endpoint; resolves to { key, url }. */
async function uploadMedia(kind, blob, { onProgress, signal } = {}) {
  const token = await getAccessToken();
  if (!token) throw Object.assign(new Error('unauthenticated'), { code: 'unauthenticated' });
  const contentType = kind === 'video' ? (videoContentType(blob) || 'video/mp4') : (blob.type || 'image/jpeg');
  const text = await xhrPutFile(apiUrl(`/api/media/upload?kind=${kind}`), blob, {
    contentType,
    headers: { Authorization: `Bearer ${token}` },
    onProgress,
    signal,
  });
  const data = JSON.parse(text || '{}');
  if (!data?.key || !data?.url) throw new Error('upload_failed');
  return data;
}

export async function updateProfileAvatar(dataUrl) {
  const session = await getSession();
  const userId = session?.user?.id || session?.profile?.id;
  if (!userId) throw new Error(t('err.signInForPhoto'));
  const input = String(dataUrl || '').trim();
  const clearing = !input;
  if (!clearing && !input.startsWith('data:image/')) {
    throw new Error(t('image.err.choose'));
  }

  let avatarUrl = clearing ? '' : input;
  if (useCloud()) {
    // Cloud: the picture goes to R2 (avatars/<uid>/...), the profile keeps only its URL.
    if (!clearing) {
      try {
        avatarUrl = (await uploadMedia('avatar', dataUrlToBlob(input))).url;
      } catch (err) {
        throw new Error(err?.code === 'unauthenticated' ? t('err.signIn') : t('err.photoSave'));
      }
    }
    try {
      await updateDoc(doc(db, 'profiles', userId), { avatar_url: avatarUrl });
    } catch (err) {
      throw new Error(clearing ? t('err.photoRemove') : t('err.photoSave'), { cause: err });
    }
    if (auth?.currentUser) firebaseUpdateProfile(auth.currentUser, { photoURL: avatarUrl || null }).catch(() => {});
  }

  writeAvatarCache(userId, avatarUrl);
  const users = read(LS_USERS);
  const local = users.find((u) => u.id === userId);
  if (local) {
    local.avatar_url = avatarUrl;
    if (clearing) {
      delete local.avatar;
      delete local.photo;
      delete local.image;
    }
    write(LS_USERS, users);
  }

  invalidateSessionCache();
  return { avatar_url: avatarUrl };
}

export async function clearProfileAvatar() {
  return updateProfileAvatar('');
}

export async function updateProfile({ displayName, bio } = {}) {
  const session = await getSession();
  const userId = session?.user?.id || session?.profile?.id;
  if (!userId) throw new Error(t('err.signInForProfile'));

  const name = String(displayName || '').trim();
  if (!name) throw new Error(t('err.nameRequired'));
  if (name.length > PROFILE_NAME_MAX) throw new Error(t('err.nameTooLong'));

  const bioText = String(bio || '').trim().slice(0, PROFILE_BIO_MAX);
  writeBioCache(userId, bioText);

  const users = read(LS_USERS);
  const local = users.find((u) => u.id === userId);
  if (local) {
    local.display_name = name;
    local.bio = bioText;
    write(LS_USERS, users);
  }

  if (useCloud()) {
    try {
      await updateDoc(doc(db, 'profiles', userId), { display_name: name, bio: bioText });
    } catch (err) {
      throw new Error(err?.message || t('err.profileSave'));
    }
    if (auth?.currentUser) firebaseUpdateProfile(auth.currentUser, { displayName: name }).catch(() => {});
  }

  invalidateSessionCache();
  return { display_name: name, bio: bioText };
}

// ─── Admin notifications ───

function notifyAdmin({ type, title, body, spotId, userId }) {
  const notifications = read(LS_NOTIFICATIONS);
  notifications.unshift({
    id: uid(),
    type,
    title,
    body,
    spot_id: spotId,
    user_id: userId,
    read: false,
    created_at: new Date().toISOString(),
  });
  write(LS_NOTIFICATIONS, notifications.slice(0, 100));
}

export async function getAdminNotifications() {
  if (useCloud()) {
    try {
      const qs = await getDocs(query(collection(db, 'admin_notifications'), orderBy('created_at', 'desc'), qLimit(50)));
      return rowsOf(qs);
    } catch (err) {
      if (!isNetworkFetchError(err)) throw err;
      markCloudUnreachable();
    }
  }
  return read(LS_NOTIFICATIONS);
}

export async function getUnreadNotificationCount() {
  const all = await getAdminNotifications();
  return all.filter((n) => !n.read).length;
}

export async function markNotificationsRead() {
  if (useCloud()) {
    const qs = await getDocs(query(collection(db, 'admin_notifications'), where('read', '==', false)));
    for (let i = 0; i < qs.docs.length; i += 400) {
      const batch = writeBatch(db);
      qs.docs.slice(i, i + 400).forEach((d) => batch.update(d.ref, { read: true }));
      await batch.commit();
    }
    return;
  }
  const all = read(LS_NOTIFICATIONS).map((n) => ({ ...n, read: true }));
  write(LS_NOTIFICATIONS, all);
}

export async function submitSpotReport({ spotId, spotName, userId, reason, details = '' }) {
  const body = details ? `${reason} — ${details}` : reason;
  const title = `דיווח על ספוט: ${spotName}`;

  if (useCloud()) {
    const id = uid();
    await setDoc(doc(db, 'admin_notifications', id), {
      id,
      type: 'report',
      title: title.slice(0, 300),
      body: String(body || '').slice(0, 2000),
      spot_id: spotId || null,
      user_id: userId || null,
      read: false,
      created_at: serverTimestamp(),
    });
    return;
  }

  notifyAdmin({ type: 'report', title, body, spotId, userId });
}

// ─── Spots ───

function uniqueMediaList(...lists) {
  const seen = new Set();
  const out = [];
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      const value = String(item || '').trim();
      if (!value || seen.has(value) || RETIRED_MEDIA_SRCS.has(value)) continue;
      seen.add(value);
      out.push(value);
    }
  }
  return out;
}

const RETIRED_SPOT_IDS = new Set(['rosh-hanikra-ledge', 'banias', 'gilbon']);
const FORCE_SEED_NAME_IDS = new Set([
  'kishon-bridge',
  'rosh-hanikra',
  'ein-ayit',
  'fasael-pool',
  'meshushim',
  'eilat-obs-roof',
  'eilat-observatory',
]);
const FORCE_SEED_IMAGES_IDS = new Set(['saar-fall', 'ein-ayit', 'eilat-obs-roof', 'eilat-observatory', 'ein-gev-pillars']);
const FORCE_SEED_COORDS_IDS = new Set(['eilat-obs-roof', 'eilat-observatory', 'ein-gev-pillars', 'ein-samia']);

function stripUnverifiedFromTitle(name) {
  return String(name || '')
    .replace(/\s*[—–\-·,]?\s*לא אומת\s*$/u, '')
    .replace(/\s+לא אומת\s*$/u, '')
    .trim();
}

/** Strip jump-height suffixes from titles; keep place names like «— נחל ערוגות». */
function stripHeightFromTitle(name) {
  return String(name || '')
    .replace(
      /\s+(?:כ[־\-]?)?\d+(?:[.,]\d+)?(?:\s*[–\-]\s*\d+(?:[.,]\d+)?)?\s*(?:מטרים|מטר|מ׳|מ'|מ\.?|m)\b\.?\s*$/iu,
      ''
    )
    .trim();
}

function persistIdList(key, id) {
  const value = String(id || '');
  if (!value) return;
  const ids = read(key, []).map(String);
  if (!ids.includes(value)) {
    ids.push(value);
    write(key, ids);
  }
}

function deletedSpotIdSet(extraIds = []) {
  return new Set([
    ...RETIRED_SPOT_IDS,
    ...(Array.isArray(deletedSpotIdsSeed) ? deletedSpotIdsSeed : []).map(String),
    ...read(LS_DELETED_SPOTS, []).map(String),
    ...extraIds.map(String),
  ]);
}

function isDeletedSpot(id, extraIds = []) {
  return deletedSpotIdSet(extraIds).has(String(id || ''));
}

function isRetiredSpot(id) {
  return isDeletedSpot(id);
}

function isUnverifiedSpot(spot) {
  return Boolean(spot?.unverified);
}

async function currentViewerIsAdmin() {
  try {
    const session = await getSession();
    return Boolean(session && isAdmin(session.profile, session.user));
  } catch {
    return false;
  }
}

function withoutRetiredSpots(list, extraDeletedIds = []) {
  const deleted = deletedSpotIdSet(extraDeletedIds);
  return (list || []).filter((s) => s && !deleted.has(String(s.id)));
}

function isPubliclyListedSpot(spot) {
  return spot?.listed === true;
}

/** Hidden from guests: unverified and not explicitly listed (unlike meshushim / jordan-pipe-bridge). */
export function isAdminOnlySpot(spot) {
  return isUnverifiedSpot(spot) && !isPubliclyListedSpot(spot);
}

function visibleSpotsForViewer(list, admin) {
  if (admin) return list || [];
  return (list || []).filter((s) => !isUnverifiedSpot(s) || isPubliclyListedSpot(s));
}

function seedRecordForSpot(spot) {
  const id = String(spot?.id || '');
  return (
    seedSpots.find((s) => s.id === id) ||
    seedSpots.find((s) => Array.isArray(s.aliases) && s.aliases.map(String).includes(id)) ||
    null
  );
}

function overlaySeedFields(spot) {
  const seed = seedRecordForSpot(spot);
  if (!seed) return { ...spot, name: stripHeightFromTitle(stripUnverifiedFromTitle(spot?.name)) };
  const forceDraftCopy = seed.id === 'eilat-obs-roof';
  const instagram_url = forceDraftCopy
    ? ''
    : normalizeInstagramUrl(seed.instagram_url || spot.instagram_url || spot.instagram_video);
  const forceSeedImages = FORCE_SEED_IMAGES_IDS.has(seed.id);
  const videos = forceDraftCopy
    ? uniqueMediaList(seed.videos)
    : seed.id === 'ein-ayit'
      ? uniqueMediaList(seed.videos, spot.videos)
      : uniqueMediaList(spot.videos, seed.videos);
  const images = forceDraftCopy
    ? uniqueMediaList(seed.images)
    : forceSeedImages
      ? uniqueMediaList(seed.images, spot.images)
      : uniqueMediaList(spot.images, seed.images);
  return {
    ...seed,
    ...spot,
    id: seed.id,
    image: forceDraftCopy
      ? ''
      : forceSeedImages
      ? (seed.image || (spot.image && !RETIRED_MEDIA_SRCS.has(String(spot.image)) ? spot.image : '') || '')
      : ((spot.image && !RETIRED_MEDIA_SRCS.has(String(spot.image)) ? spot.image : '') || seed.image),
    images: images.length ? images : forceDraftCopy ? [] : spot.images || seed.images,
    videos: videos.length ? videos : forceDraftCopy ? [] : spot.videos || seed.videos,
    instagram_url: forceDraftCopy ? '' : (instagram_url || seed.instagram_url || spot.instagram_url || ''),
    name: stripHeightFromTitle(
      stripUnverifiedFromTitle(
        FORCE_SEED_NAME_IDS.has(seed.id) || FORCE_SEED_NAME_IDS.has(spot.id)
          ? (seed.name || spot.name)
          : (spot.name || seed.name)
      )
    ),
    aliases: Array.isArray(seed.aliases) ? seed.aliases : spot.aliases,
    warnings:
      seed.id === 'ein-sataf' || seed.id === 'dafna-raz' || seed.id === 'ein-ayit' || forceDraftCopy
        ? ''
        : (seed.warnings || spot.warnings || ''),
    description: seed.id === 'dafna-raz' || forceDraftCopy
      ? (seed.description || '')
      : (seed.description || spot.description || ''),
    unverified: seed.unverified === false ? false : Boolean(seed.unverified || spot.unverified),
    listed: Object.prototype.hasOwnProperty.call(seed, 'listed')
      ? seed.listed === true
      : Boolean(spot.listed),
    height_min: seed.height_min ?? spot.height_min,
    height_max: seed.height_max ?? spot.height_max,
    height_estimated: seed.height_estimated ?? spot.height_estimated,
    height_label: forceDraftCopy ? '' : (seed.height_label || spot.height_label || ''),
    jump_heights: Array.isArray(seed.jump_heights) ? seed.jump_heights : (spot.jump_heights || seed.jump_heights),
    season: seed.id === 'dafna-raz' || forceDraftCopy ? (seed.season || '') : (seed.season || spot.season),
    water_depth: forceDraftCopy ? '' : (seed.water_depth || spot.water_depth),
    rocks: normalizeRocks(seed.rocks ?? seed.rocks_below ?? spot.rocks ?? spot.rocks_below),
    depth_known: seed.depth_known ?? spot.depth_known,
    entry_type: seed.entry_type || spot.entry_type,
    accessibility: seed.accessibility || spot.accessibility,
    waze_query: seed.waze_query || spot.waze_query || '',
    image_captions: seed.image_captions || spot.image_captions,
    ...(seed.location_approx === false || FORCE_SEED_COORDS_IDS.has(seed.id)
      ? { lat: seed.lat, lng: seed.lng, location_approx: seed.location_approx === true }
      : {}),
  };
}

function seedCoveredIdSet() {
  return new Set(
    seedSpots.flatMap((s) => [s.id, ...(Array.isArray(s.aliases) ? s.aliases.map(String) : [])])
  );
}

function mergeSeedWithLocal(extraDeletedIds = []) {
  const local = read(LS_SPOTS);
  const seedIds = seedCoveredIdSet();
  const deleted = deletedSpotIdSet(extraDeletedIds);
  return withoutRetiredSpots(
    [
      ...seedSpots.map((s) => overlaySeedFields(s)),
      ...local.filter((s) => !seedIds.has(s.id) && s.status === 'approved'),
    ].filter((s) => !deleted.has(String(s?.id))),
    extraDeletedIds
  );
}

async function loadApprovedSpots() {
  if (!(await canUseSite())) return [];
  if (useCloud()) {
    try {
      const spots = collection(db, 'spots');
      const [approvedQs, deletedQs] = await Promise.all([
        getDocs(query(spots, where('status', '==', 'approved'))),
        getDocs(query(spots, where('status', '==', 'deleted'))).catch(() => null),
      ]);
      const data = rowsOf(approvedQs).sort(byNewest());
      const cloudDeletedIds = deletedQs ? rowsOf(deletedQs).map((s) => s.id) : [];
      const dbIds = new Set([...data.map((s) => s.id), ...cloudDeletedIds]);
      for (const row of data) {
        const seed = seedRecordForSpot(row);
        if (seed) dbIds.add(seed.id);
      }
      const extras = seedSpots.filter((s) => !dbIds.has(s.id));
      return withoutRetiredSpots([...data.map(overlaySeedFields), ...extras], cloudDeletedIds);
    } catch (err) {
      if (!isNetworkFetchError(err)) throw err;
      markCloudUnreachable();
    }
  }
  return mergeSeedWithLocal();
}

export async function getAllSpots() {
  if (!(await canUseSite())) return [];
  const [spots, admin] = await Promise.all([loadApprovedSpots(), currentViewerIsAdmin()]);
  return visibleSpotsForViewer(spots, admin);
}

/**
 * Spot ids this viewer must not see content for (admin-only spots). Content
 * tagged with anything else — custom:/free-text, aliases, deleted or unknown
 * spots — is kept. See docs/LESSONS.md #1.
 */
async function getHiddenSpotIds() {
  const [spots, admin] = await Promise.all([loadApprovedSpots(), currentViewerIsAdmin()]);
  return hiddenSpotIdSet(spots, visibleSpotsForViewer(spots, admin));
}

/** userId -> profile row for live names/avatars; {} when unavailable. */
async function fetchProfilesById(userIds) {
  const ids = [...new Set((userIds || []).filter(Boolean).map(String))];
  const byId = {};
  if (!ids.length) return byId;
  if (useCloud()) {
    try {
      const rows = await inChunks(ids, async (chunk) =>
        rowsOf(await getDocs(query(collection(db, 'profiles'), where(documentId(), 'in', chunk)))));
      rows.forEach((p) => { byId[p.id] = p; });
    } catch {
      /* stored copies stay as fallback */
    }
  }
  const locals = read(LS_USERS, []);
  (Array.isArray(locals) ? locals : []).forEach((u) => {
    if (u?.id && ids.includes(String(u.id)) && !byId[u.id]) byId[u.id] = u;
  });
  return byId;
}

/** Admin: userId -> sign-in email (accounts/{uid}, admin-readable only). */
async function fetchEmailsById(userIds) {
  const byId = {};
  if (!useCloud()) return byId;
  try {
    const rows = await inChunks(userIds, async (chunk) =>
      rowsOf(await getDocs(query(collection(db, 'accounts'), where(documentId(), 'in', chunk)))));
    rows.forEach((a) => { byId[a.id] = a.email || ''; });
  } catch {
    /* not an admin / offline */
  }
  return byId;
}

export async function getSpot(id) {
  if (isDeletedSpot(id)) return null;
  const admin = await currentViewerIsAdmin();
  const spots = visibleSpotsForViewer(await loadApprovedSpots(), admin);
  const key = String(id || '');
  const found = spots.find(
    (s) => s.id === key || (Array.isArray(s.aliases) && s.aliases.map(String).includes(key))
  );
  if (found) return found;
  if (!admin) return null;

  const pending = await getPendingSpots();
  return pending.find((s) => s.id === id) || null;
}

export async function getPendingSpots() {
  if (useCloud()) {
    try {
      const qs = await getDocs(query(collection(db, 'spots'), where('status', '==', 'pending')));
      const rows = rowsOf(qs).sort(byNewest());
      const ids = rows.map((r) => r.created_by);
      const [profiles, emails] = await Promise.all([fetchProfilesById(ids), fetchEmailsById(ids)]);
      return rows.map((r) => ({
        ...r,
        profiles: r.created_by ? { display_name: profiles[r.created_by]?.display_name || '', email: emails[r.created_by] || '' } : null,
      }));
    } catch (err) {
      if (isNetworkFetchError(err)) {
        markCloudUnreachable();
        return read(LS_PENDING);
      }
      throw err;
    }
  }
  return read(LS_PENDING);
}

function collectJumpHeights(spot) {
  const fromList = Array.isArray(spot.jump_heights) ? spot.jump_heights : [];
  const fromMinMax = [spot.height_min, spot.height_max];
  return [...new Set([...fromList, ...fromMinMax].map(Number).filter((n) => n > 0))].sort(
    (a, b) => a - b
  );
}

export function normalizeInstagramUrl(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  const withProtocol = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
  try {
    const parsed = new URL(withProtocol);
    const host = parsed.hostname.toLowerCase();
    if (host !== 'instagram.com' && !host.endsWith('.instagram.com')) return '';
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    parsed.protocol = 'https:';
    return parsed.toString();
  } catch {
    return '';
  }
}


async function insertSpotRow(newSpot) {
  await setDoc(doc(db, 'spots', newSpot.id), { ...newSpot, created_at: serverTimestamp() });
  return newSpot;
}

function buildSpotRecord(spot, userId, profile) {
  const heights = collectJumpHeights(spot);
  const height_min = heights.length ? Math.min(...heights) : 0;
  const height_max = heights.length ? Math.max(...heights) : 0;
  const region = ['north', 'center', 'south'].includes(spot.region) ? spot.region : 'north';
  const accessibility = ['easy', 'medium', 'hard'].includes(spot.accessibility)
    ? spot.accessibility
    : 'medium';

  const record = {
    id: uid(),
    name: String(spot.name || '').trim(),
    region,
    lat: Number(spot.lat),
    lng: Number(spot.lng),
    height_min,
    height_max,
    accessibility,
    rocks: normalizeRocks(spot.rocks ?? spot.rocks_below),
    rocks_below: normalizeRocks(spot.rocks ?? spot.rocks_below) === 'אין' ? false : true,
    depth_known: Boolean(spot.depth_known),
    water_depth: spot.water_depth || 'לא ידוע',
    season: String(spot.season || '').trim(),
    warnings: String(spot.warnings || '').trim(),
    description: String(spot.description || '').trim(),
    created_by: userId,
    created_at: new Date().toISOString(),
    status: isAdmin(profile) ? 'approved' : 'pending',
  };
  const instagram_url = normalizeInstagramUrl(spot.instagram_url || spot.instagram_video);
  if (instagram_url) record.instagram_url = instagram_url;
  return record;
}

export function getFavoriteIds() {
  return read(LS_FAVORITES, []).map(String);
}

export function isFavorite(spotId) {
  return getFavoriteIds().includes(String(spotId));
}

export function toggleFavorite(spotId) {
  const id = String(spotId);
  const ids = getFavoriteIds();
  const next = ids.includes(id) ? ids.filter((item) => item !== id) : [...ids, id];
  write(LS_FAVORITES, next);
  return next.includes(id);
}

export async function getFavoriteSpots() {
  const ids = new Set(getFavoriteIds());
  if (!ids.size) return [];
  const spots = await getAllSpots();
  return spots.filter((spot) => ids.has(String(spot.id)));
}

export async function addSpot(spot, userId, profile) {
  const newSpot = buildSpotRecord(spot, userId, profile);

  if (isAdmin(profile)) {
    if (useCloud()) {
      const data = await insertSpotRow(newSpot);
      return { spot: data, pending: false };
    }
    const local = read(LS_SPOTS);
    local.push(newSpot);
    write(LS_SPOTS, local);
    return { spot: newSpot, pending: false };
  }

  if (useCloud()) {
    const data = await insertSpotRow(newSpot);
    const id = uid();
    await setDoc(doc(db, 'admin_notifications', id), {
      id,
      type: 'new_spot',
      title: 'ספוט חדש ממתין לאישור',
      body: String(spot.name || '').slice(0, 2000),
      spot_id: newSpot.id,
      user_id: userId,
      read: false,
      created_at: serverTimestamp(),
    }).catch(() => {});
    return { spot: data, pending: true };
  }

  const pending = read(LS_PENDING);
  pending.push(newSpot);
  write(LS_PENDING, pending);

  const submitter = (await getProfile(userId))?.display_name || t('common.user');
  notifyAdmin({
    type: 'new_spot',
    title: 'ספוט חדש ממתין לאישור',
    body: `${spot.name} — הוגש על ידי ${submitter}`,
    spotId: newSpot.id,
    userId,
  });

  return { spot: newSpot, pending: true };
}

export async function approveSpot(spotId) {
  await requireAdminSession();
  const id = String(spotId || '').trim();
  if (!id) throw new Error(t('err.spotNotFound'));

  if (useCloud()) {
    // Through the Worker: it also notifies the creator (push) and writes the audit log.
    return callWorkerApi('/api/admin/spots/moderate', { spot_id: id, action: 'approve' });
  }

  const pending = read(LS_PENDING);
  const idx = pending.findIndex((s) => String(s.id) === id);
  if (idx === -1) throw new Error(t('err.spotNotFound'));

  const [spot] = pending.splice(idx, 1);
  spot.status = 'approved';
  write(LS_PENDING, pending);

  const approved = read(LS_SPOTS);
  approved.push(spot);
  write(LS_SPOTS, approved);
  return spot;
}

export async function rejectSpot(spotId) {
  await requireAdminSession();
  const id = String(spotId || '').trim();
  if (!id) throw new Error(t('err.spotNotFound'));

  if (useCloud()) {
    // status 'rejected' (kept for the record) + push to the creator, through the Worker.
    await callWorkerApi('/api/admin/spots/moderate', { spot_id: id, action: 'reject' });
    return;
  }

  const pending = read(LS_PENDING).filter((s) => String(s.id) !== id);
  write(LS_PENDING, pending);
}

export async function deleteSpot(spotId) {
  await requireAdminSession();
  const id = String(spotId || '').trim();
  if (!id) throw new Error(t('err.spotNotFound'));

  persistIdList(LS_DELETED_SPOTS, id);
  write(LS_SPOTS, read(LS_SPOTS).filter((s) => String(s.id) !== id));
  write(LS_PENDING, read(LS_PENDING).filter((s) => String(s.id) !== id));

  if (useCloud()) {
    const ref = doc(db, 'spots', id);
    const existing = await getDoc(ref);
    if (existing.exists()) {
      await updateDoc(ref, { status: 'deleted' });
    } else {
      // Seed spots have no document: a 'deleted' tombstone hides them for everyone.
      const seed = seedSpots.find((s) => s.id === id);
      await setDoc(ref, {
        id,
        name: seed?.name || id,
        region: seed?.region || 'north',
        lat: Number(seed?.lat) || 0,
        lng: Number(seed?.lng) || 0,
        height_min: Number(seed?.height_min) || 0,
        height_max: Number(seed?.height_max) || 0,
        status: 'deleted',
        created_at: serverTimestamp(),
      });
    }
  }

  await logAudit('SPOT_DELETED', null, id);
}

export async function getRecentUserSpots(limit = 10) {
  if (useCloud()) {
    try {
      const qs = await getDocs(query(collection(db, 'spots'), orderBy('created_at', 'desc'), qLimit(limit)));
      const rows = rowsOf(qs);
      const profiles = await fetchProfilesById(rows.map((r) => r.created_by));
      return rows.map((r) => ({ ...r, profiles: r.created_by ? { display_name: profiles[r.created_by]?.display_name || '' } : null }));
    } catch {
      return [];
    }
  }

  const all = [
    ...read(LS_PENDING).map((s) => ({ ...s, status: 'pending' })),
    ...read(LS_SPOTS).map((s) => ({ ...s, status: s.status || 'approved' })),
  ];
  return all.sort((a, b) => new Date(b.created_at) - new Date(a.created_at)).slice(0, limit);
}

// ─── Experiences ───

export async function getExperiences(spotId) {
  if (useCloud()) {
    const qs = await getDocs(query(collection(db, 'experiences'), where('spot_id', '==', String(spotId))));
    const rows = rowsOf(qs).sort(byNewest());
    const profiles = await fetchProfilesById(rows.map((r) => r.user_id));
    return rows.map((r) => ({ ...r, profiles: { display_name: profiles[r.user_id]?.display_name || t('common.user') } }));
  }

  const all = read(LS_EXPERIENCES);
  const users = read(LS_USERS);
  return all
    .filter((e) => e.spot_id === spotId)
    .map((e) => ({
      ...e,
      profiles: users.find((u) => u.id === e.user_id) || { display_name: t('common.user') },
    }))
    .sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
}

export async function addExperience({ spotId, userId, text, rating, photos = [] }) {
  const exp = {
    id: uid(),
    spot_id: spotId,
    user_id: userId,
    text,
    rating,
    photos,
    created_at: new Date().toISOString(),
  };

  if (useCloud()) {
    await setDoc(doc(db, 'experiences', exp.id), { ...exp, created_at: serverTimestamp() });
    return exp;
  }

  const all = read(LS_EXPERIENCES);
  all.push(exp);
  write(LS_EXPERIENCES, all);
  return exp;
}

// ─── Jumps ───

export async function getJumps(userId) {
  if (useCloud()) {
    const qs = await getDocs(query(collection(db, 'jumps'), where('user_id', '==', String(userId))));
    const rows = rowsOf(qs).sort(byNewest('jumped_at'));
    const spots = rows.length ? await getAllSpots() : [];
    return rows.map((j) => ({ ...j, spots: { name: spots.find((s) => s.id === j.spot_id)?.name || t('common.spot') } }));
  }

  const all = read(LS_JUMPS);
  const spots = await getAllSpots();
  return all
    .filter((j) => j.user_id === userId)
    .map((j) => ({
      ...j,
      spots: spots.find((s) => s.id === j.spot_id) || { name: t('common.spot') },
    }))
    .sort((a, b) => new Date(b.jumped_at) - new Date(a.jumped_at));
}

export async function addJump({ spotId, userId, height, notes = '' }) {
  const jump = {
    id: uid(),
    spot_id: spotId,
    user_id: userId,
    height,
    notes,
    jumped_at: new Date().toISOString(),
  };

  if (useCloud()) {
    await setDoc(doc(db, 'jumps', jump.id), { ...jump, height: Number(height) || 0, jumped_at: serverTimestamp() });
    return jump;
  }

  const all = read(LS_JUMPS);
  all.push(jump);
  write(LS_JUMPS, all);
  return jump;
}

export async function getUserVisits(userId) {
  const jumps = await getJumps(userId);
  const experiences = useCloud()
    ? []
    : read(LS_EXPERIENCES).filter((e) => e.user_id === userId);

  const spotIds = new Set([
    ...jumps.map((j) => j.spot_id),
    ...experiences.map((e) => e.spot_id),
  ]);

  const spots = await getAllSpots();
  return [...spotIds].map((id) => spots.find((s) => s.id === id)).filter(Boolean);
}

// ─── Community: spot posts + meetups ───

async function requireUserSession() {
  const session = await getSession();
  if (!session?.user) {
    throw new Error(t('auth.required'));
  }
  if (!hasApprovedAccess(session.profile, session.user)) {
    throw new Error(t('wait.title'));
  }
  return session;
}

export function isCloudSignedIn(session) {
  if (!session?.user?.id) return false;
  if (!hasCloud) return true;
  const user = session.user;
  const authed = user.aud === 'authenticated' || user.role === 'authenticated';
  return authed && Boolean(session.accessToken);
}

async function requireCloudUserSession() {
  if (hasCloud) {
    if (!useCloud()) {
      throw new Error(t('err.noServer'));
    }
    const session = await getSession();
    if (!isCloudSignedIn(session)) {
      throw new Error(t('err.signIn'));
    }
    return session;
  }
  return requireUserSession();
}

/** Firestore has no missing tables; a missing composite index is the closest thing (failed-precondition). */
function isMissingRelationError(err) {
  const missing = String(err?.code || '') === 'failed-precondition' && /index/i.test(String(err?.message || ''));
  if (missing) reportMissingSchema(err, 'index');
  return missing;
}

function isMissingTableError(err) {
  return isMissingRelationError(err);
}

function isPermissionWriteError(err) {
  const code = String(err?.code || '');
  const msg = String(err?.message || '');
  return (
    code === 'permission-denied' ||
    code === 'unauthenticated' ||
    code === 'forbidden' ||
    code === 'not_approved' ||
    /permission/i.test(msg) ||
    /not authenticated/i.test(msg)
  );
}

/** A message this app produced (any language), not a raw Firebase / network error. */
function isAppMessage(msg) {
  return Boolean(msg) && Object.values(STRINGS[readLang()] || {}).includes(msg);
}

function socialWriteError(err, fallback) {
  const code = String(err?.code || '');
  const msg = String(err?.message || '');
  if (isMissingRelationError(err)) return fallback;
  if (isPermissionWriteError(err)) {
    // Rules / the Worker also refuse accounts that are still waiting for approval.
    return code === 'unauthenticated' ? t('err.signIn') : t('err.forbiddenAction');
  }
  if (isNetworkFetchError(err)) return VIDEO_ERR.network;
  // Our own (translated) messages pass through; raw SDK errors get the fallback.
  return /[\u0590-\u05FF]/.test(msg) || isAppMessage(msg) ? msg : fallback;
}

function jumpVideoInsertError(err, fallback) {
  const code = String(err?.code || '');
  if (code === 'not_configured' || code === 'project_not_configured' || code === 'project_mismatch' || code === 'media_not_configured') {
    return VIDEO_ERR.server;
  }
  if (isPermissionWriteError(err)) return VIDEO_ERR.forbidden;
  if (code === 'upload_missing') return t('err.uploadIncomplete');
  if (code === 'spot_required') return t('err.tagSpot');
  if (isNetworkFetchError(err)) return VIDEO_ERR.network;
  return fallback;
}

function logJumpPublish(step, extra = {}) {
  const safe = { step };
  if (extra.code) safe.code = String(extra.code);
  if (extra.message) safe.message = String(extra.message).slice(0, 180);
  if (extra.hint) safe.hint = String(extra.hint).slice(0, 120);
  if (extra.id) safe.id = String(extra.id);
  if (extra.bytes != null) safe.bytes = Number(extra.bytes) || 0;
  if (extra.spotId) safe.spotId = String(extra.spotId);
  console.info('[reels-publish]', safe);
}

function mergeById(primary = [], secondary = []) {
  const map = new Map();
  for (const row of secondary) {
    if (row?.id) map.set(row.id, row);
  }
  for (const row of primary) {
    if (row?.id) map.set(row.id, row);
  }
  return [...map.values()];
}

function sessionDisplayName(session) {
  return (
    session?.profile?.display_name ||
    authDisplayName(session?.user) ||
    t('common.user')
  );
}

function normalizeSpotPost(row) {
  if (!row) return null;
  return {
    id: row.id,
    spotId: row.spotId || row.spot_id,
    userId: row.userId || row.user_id,
    displayName: row.displayName || row.display_name || row.profiles?.display_name || t('common.user'),
    text: row.text || '',
    photo: row.photo || '',
    createdAt: row.createdAt || row.created_at,
  };
}

function normalizeMeetup(row) {
  if (!row) return null;
  return {
    id: row.id,
    spotId: row.spotId || row.spot_id,
    spotName: row.spotName || row.spot_name || t('common.spot'),
    userId: row.userId || row.user_id,
    displayName: row.displayName || row.display_name || row.profiles?.display_name || t('common.user'),
    when: row.when || row.meetup_at,
    note: row.note || '',
    createdAt: row.createdAt || row.created_at,
  };
}

async function tryCloudTable(fn) {
  if (!useCloud()) return null;
  try {
    return await fn();
  } catch (err) {
    if (isNetworkFetchError(err)) markCloudUnreachable();
    if (isMissingTableError(err) || isNetworkFetchError(err)) return null;
    return null;
  }
}

export async function getSpotPosts(spotId = null) {
  if (!(await canUseSite())) return [];
  let cloudRows = [];
  const cloud = await tryCloudTable(async () => {
    const base = collection(db, 'spot_posts');
    const qs = await getDocs(spotId ? query(base, where('spot_id', '==', String(spotId))) : query(base, orderBy('created_at', 'desc'), qLimit(300)));
    return rowsOf(qs);
  });
  if (cloud) cloudRows = cloud;

  const local = read(LS_SPOT_POSTS, [])
    .filter((p) => (spotId ? String(p.spotId || p.spot_id) === String(spotId) : true));

  const posts = withoutBlockedUsers(
    mergeById(cloudRows.map(normalizeSpotPost), local.map(normalizeSpotPost)).filter(Boolean),
    await getBlockedUserIds()
  ).sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  return applyLiveNames(posts, await fetchProfilesById(posts.map((p) => p.userId)));
}

export async function addSpotPost({ spotId, text = '', photo = '' }) {
  const session = await requireUserSession();
  const trimmed = String(text || '').trim();
  if (!trimmed && !photo) {
    throw new Error(t('err.postEmpty'));
  }

  const post = {
    id: uid(),
    spotId,
    userId: session.user.id,
    displayName: sessionDisplayName(session).slice(0, PROFILE_NAME_MAX),
    text: trimmed,
    photo: photo || '',
    createdAt: new Date().toISOString(),
  };

  const cloudOk = await tryCloudTable(async () => {
    await setDoc(doc(db, 'spot_posts', post.id), {
      id: post.id,
      spot_id: String(post.spotId || ''),
      user_id: post.userId,
      display_name: post.displayName,
      text: post.text,
      photo: post.photo,
      created_at: serverTimestamp(),
    });
    return true;
  });

  const all = read(LS_SPOT_POSTS, []);
  all.unshift(post);
  write(LS_SPOT_POSTS, all.slice(0, 200));
  return cloudOk ? post : post;
}

export async function getMeetups(options = {}) {
  const includeHidden = options.includeHidden === true;
  if (includeHidden) await requireAdminSession();
  else if (!(await canUseSite())) return [];

  let cloudRows = [];
  const cloud = await tryCloudTable(async () => rowsOf(await getDocs(query(collection(db, 'meetups'), orderBy('meetup_at', 'asc')))));
  if (cloud) cloudRows = cloud;

  const deletedMeetupIds = new Set(read(LS_DELETED_MEETUPS, []).map(String));
  const local = read(LS_MEETUPS, []);
  const all = mergeById(cloudRows.map(normalizeMeetup), local.map(normalizeMeetup))
    .filter((m) => m && !deletedMeetupIds.has(String(m.id)))
    .sort((a, b) => new Date(a.when) - new Date(b.when));

  if (includeHidden) return all;

  const hidden = await getHiddenSpotIds();
  const visible = filterBySpotVisibility(all, hidden);
  const [spots, profiles] = await Promise.all([
    getAllSpots(),
    fetchProfilesById(visible.map((m) => m.userId)),
  ]);
  return applyLiveNames(visible, profiles).map((m) => ({
    ...m,
    spotName: liveSpotName(spots, m.spotId, m.spotName),
  }));
}

export async function deleteMeetup(meetupId) {
  await requireAdminSession();
  const id = String(meetupId || '').trim();
  if (!id) throw new Error(t('err.meetupNotFound'));

  persistIdList(LS_DELETED_MEETUPS, id);
  write(
    LS_MEETUPS,
    read(LS_MEETUPS, []).filter((m) => String(m.id) !== id)
  );

  await tryCloudTable(async () => {
    await deleteDoc(doc(db, 'meetups', id));
    return true;
  });

  await logAudit('MEETUP_DELETED', null, id);
}

export async function getUpcomingMeetups() {
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  const meetups = await getMeetups();
  return meetups.filter((m) => m.when && new Date(m.when) >= start);
}

export async function addMeetup({ spotId, spotName, when, note = '' }) {
  const session = await requireUserSession();
  if (!spotId) throw new Error(t('err.chooseSpot'));
  if (!when) throw new Error(t('err.chooseDateTime'));

  const whenDate = new Date(when);
  if (Number.isNaN(whenDate.getTime())) {
    throw new Error(t('err.badDate'));
  }
  const whenIso = whenDate.toISOString();

  const meetup = {
    id: uid(),
    spotId,
    spotName: spotName || t('common.spot'),
    userId: session.user.id,
    displayName: sessionDisplayName(session).slice(0, PROFILE_NAME_MAX),
    when: whenIso,
    note: String(note || '').trim(),
    createdAt: new Date().toISOString(),
  };

  await tryCloudTable(async () => {
    await setDoc(doc(db, 'meetups', meetup.id), {
      id: meetup.id,
      spot_id: String(meetup.spotId),
      spot_name: meetup.spotName,
      user_id: meetup.userId,
      display_name: meetup.displayName,
      meetup_at: Timestamp.fromDate(whenDate),
      note: meetup.note.slice(0, 1000),
      created_at: serverTimestamp(),
    });
    return true;
  });

  const all = read(LS_MEETUPS, []);
  all.unshift(meetup);
  write(LS_MEETUPS, all.slice(0, 200));
  return meetup;
}

export async function getRecentPublicJumps(limit = 20) {
  if (!(await canUseSite())) return [];
  if (useCloud()) {
    const cloud = await tryCloudTable(async () =>
      rowsOf(await getDocs(query(collection(db, 'jumps'), orderBy('jumped_at', 'desc'), qLimit(limit)))));
    if (cloud) {
      const spots = cloud.length ? await getAllSpots() : [];
      return cloud.map((j) => ({
        id: j.id,
        spotId: j.spot_id,
        userId: j.user_id,
        displayName: t('common.user'),
        spotName: spots.find((s) => s.id === j.spot_id)?.name || t('common.spot'),
        height: j.height,
        notes: j.notes || '',
        createdAt: j.jumped_at,
      }));
    }
  }

  const spots = await getAllSpots();
  const users = read(LS_USERS, []);
  return read(LS_JUMPS, [])
    .map((j) => ({
      id: j.id,
      spotId: j.spot_id,
      userId: j.user_id,
      displayName: users.find((u) => u.id === j.user_id)?.display_name || t('common.user'),
      spotName: spots.find((s) => s.id === j.spot_id)?.name || t('common.spot'),
      height: j.height,
      notes: j.notes || '',
      createdAt: j.jumped_at,
    }))
    .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
    .slice(0, limit);
}

export async function getCommunityUpdates(limit = 40) {
  const spots = await getAllSpots();
  const hidden = await getHiddenSpotIds();

  const [posts, meetups, jumps] = await Promise.all([
    getSpotPosts(),
    getMeetups(),
    getRecentPublicJumps(limit),
  ]);
  const profiles = await fetchProfilesById([
    ...posts.map((p) => p.userId), ...meetups.map((m) => m.userId), ...jumps.map((j) => j.userId),
  ]);
  const nameOf = (item) => liveDisplayName(profiles[item.userId], item.displayName);

  const items = [
    ...posts.map((p) => ({
      type: 'spot_post',
      id: `post-${p.id}`,
      createdAt: p.createdAt,
      spotId: p.spotId,
      spotName: liveSpotName(spots, p.spotId, p.spotName),
      userId: p.userId,
      displayName: nameOf(p),
      text: p.text,
      photo: p.photo,
    })),
    ...meetups.map((m) => ({
      type: 'meetup',
      id: `meetup-${m.id}`,
      createdAt: m.createdAt,
      when: m.when,
      spotId: m.spotId,
      spotName: liveSpotName(spots, m.spotId, m.spotName),
      userId: m.userId,
      displayName: nameOf(m),
      text: m.note,
    })),
    ...jumps.map((j) => ({
      type: 'jump',
      id: `jump-${j.id}`,
      createdAt: j.createdAt,
      spotId: j.spotId,
      spotName: liveSpotName(spots, j.spotId, j.spotName),
      userId: j.userId,
      displayName: nameOf(j),
      height: j.height,
      text: j.notes,
    })),
  ];

  const blocked = await getBlockedUserIds();
  return withoutBlockedUsers(items, blocked)
    .filter((item) => item.createdAt)
    .filter((item) => filterBySpotVisibility([item], hidden).length)
    .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
    .slice(0, limit);
}

export const MAX_JUMP_VIDEO_BYTES = MAX_VIDEO_BYTES;

/** Must match storage bucket `jump-videos` allowed_mime_types (migration 006). */
export const JUMP_VIDEO_ALLOWED_MIME = ['video/mp4', 'video/quicktime', 'video/webm', 'video/3gpp', 'video/3gpp2'];

const JUMP_VIDEO_EXT_MIME = {
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  mov: 'video/quicktime',
  qt: 'video/quicktime',
  webm: 'video/webm',
  '3gp': 'video/3gpp',
  '3gpp': 'video/3gpp',
  '3g2': 'video/3gpp2',
};

/**
 * Base MIME for upload: strips parameters such as `;codecs=vp9,opus`
 * (MediaRecorder output) so the Content-Type matches the bucket allow-list.
 * Maps aliases (video/x-m4v -> video/mp4) and infers from the extension when
 * the browser leaves `file.type` empty (common on iOS Photos).
 * Returns '' when the type is not allowed.
 */
export function jumpVideoContentType(file) {
  return videoContentType(file);
}


function normalizeJumpVideo(row) {
  if (!row) return null;
  return {
    id: row.id,
    userId: row.userId || row.user_id,
    displayName: row.displayName || row.display_name || t('common.user'),
    spotId: row.spotId || row.spot_id,
    spotName: row.spotName || row.spot_name || t('common.spot'),
    caption: row.caption || '',
    videoUrl: row.videoUrl || row.video_url,
    createdAt: row.createdAt || row.created_at,
  };
}

function profilePhotoFromRow(row) {
  return (
    row?.avatar_url ||
    row?.photo_url ||
    row?.avatar ||
    row?.photo ||
    row?.image ||
    ''
  );
}

function normalizeVideoComment(row) {
  if (!row) return null;
  return {
    id: row.id,
    videoId: row.videoId || row.video_id,
    userId: row.userId || row.user_id,
    displayName: row.displayName || row.display_name || t('common.user'),
    text: row.text || '',
    createdAt: row.createdAt || row.created_at,
    avatarUrl: profilePhotoFromRow(row) || '',
  };
}

async function attachCommentProfileAvatars(comments) {
  const list = comments || [];
  const ids = [...new Set(list.map((c) => c.userId).filter(Boolean))];
  if (!ids.length || !useCloud()) return list;
  try {
    const byId = await fetchProfilesById(ids);
    return list.map((comment) => {
      const profile = byId[comment.userId];
      const avatarUrl = profilePhotoFromRow(profile) || comment.avatarUrl || '';
      const displayName =
        (profile?.display_name && !isGenericDisplayName(profile.display_name)
          ? profile.display_name
          : comment.displayName) || t('common.user');
      return { ...comment, avatarUrl, displayName };
    });
  } catch {
    return list;
  }
}


async function fetchJumpVideoRows({ limit = 40, userId = null, ids = null } = {}) {
  if (!(await canUseSite())) return [];
  if (ids && !ids.length) return [];
  const cloud = await tryCloudTable(async () => {
    const videos = collection(db, 'jump_videos');
    if (ids?.length) {
      const snaps = await Promise.all(ids.map((id) => getDoc(doc(videos, String(id))).catch(() => null)));
      return snaps.map(fromDoc).filter(Boolean).sort(byNewest());
    }
    const q = userId
      ? query(videos, where('user_id', '==', String(userId)), orderBy('created_at', 'desc'), qLimit(limit))
      : query(videos, orderBy('created_at', 'desc'), qLimit(limit));
    return rowsOf(await getDocs(q));
  });
  const rows = (cloud || []).map(normalizeJumpVideo).filter((row) => row?.videoUrl);
  // Deny-list: only reels on admin-only spots are hidden (docs/LESSONS.md #1).
  // Plus reels by users the viewer blocked (Firestore has no per-viewer filter: done here).
  return withoutBlockedUsers(filterBySpotVisibility(rows, await getHiddenSpotIds()), await getBlockedUserIds());
}

export async function getJumpVideos(limit = 40) {
  return fetchJumpVideoRows({ limit });
}

export async function getJumpVideosByUser(userId, limit = 60) {
  if (!userId) return [];
  return fetchJumpVideoRows({ limit, userId });
}

export async function getJumpVideoById(videoId) {
  if (!videoId) return null;
  const rows = await fetchJumpVideoRows({ ids: [videoId], limit: 1 });
  return rows[0] || null;
}


export async function getMySavedJumpVideos(limit = 80) {
  if (!useCloud()) throw new Error(t('err.offlineSaved'));
  const session = await getSession();
  if (!isCloudSignedIn(session)) {
    throw new Error(t('err.signInSaved'));
  }

  let rows;
  try {
    rows = rowsOf(await getDocs(query(collection(db, 'jump_video_saves'),
      where('user_id', '==', session.user.id), orderBy('created_at', 'desc'), qLimit(limit))));
  } catch (err) {
    if (isMissingRelationError(err)) throw new Error(t('err.savesUnavailable'));
    throw new Error(socialWriteError(err, t('err.loadSaved')));
  }

  const ids = [...new Set(rows.map((row) => row.video_id).filter(Boolean))];
  if (!ids.length) return [];
  const videos = await fetchJumpVideoRows({ ids, limit: ids.length });
  const byId = Object.fromEntries(videos.map((video) => [video.id, video]));
  return ids.map((id) => byId[id]).filter(Boolean);
}

async function attachReelAuthorProfiles(list) {
  const userIds = [...new Set(list.map((v) => v.userId).filter(Boolean))];
  const byId = userIds.length ? await fetchProfilesById(userIds) : {};
  list.forEach((video) => {
    const profile = withCachedAvatar(byId[video.userId] || { id: video.userId });
    video.avatarUrl = profilePhotoFromRow(profile) || video.avatarUrl || '';
    // The live profile name wins over the copy stored on the reel at upload time.
    video.displayName = liveDisplayName(profile, video.displayName);
  });
}

export async function decorateReelsVideos(videos, viewerUserId = null) {
  const list = (videos || []).map((video) => ({
    ...video,
    avatarUrl: '',
    likeCount: 0,
    liked: false,
    commentCount: 0,
    likesAvailable: true,
    saved: false,
    savesAvailable: true,
  }));
  await attachReelAuthorProfiles(list);
  const ids = list.map((v) => v.id).filter(Boolean);
  if (!ids.length || !useCloud()) return list;

  const byVideo = (rows) => rows.reduce((acc, row) => {
    acc[row.video_id] = (acc[row.video_id] || 0) + 1;
    return acc;
  }, {});

  try {
    const likeRows = await inChunks(ids, async (chunk) =>
      rowsOf(await getDocs(query(collection(db, 'jump_video_likes'), where('video_id', 'in', chunk)))));
    const counts = byVideo(likeRows);
    const liked = new Set(likeRows.filter((r) => viewerUserId && r.user_id === viewerUserId).map((r) => r.video_id));
    list.forEach((video) => {
      video.likeCount = counts[video.id] || 0;
      video.liked = liked.has(video.id);
    });
  } catch {
    list.forEach((video) => {
      video.likesAvailable = false;
    });
  }

  if (viewerUserId) {
    try {
      const saveRows = await inChunks(ids, async (chunk) =>
        rowsOf(await getDocs(query(collection(db, 'jump_video_saves'), where('user_id', '==', viewerUserId), where('video_id', 'in', chunk)))));
      const saved = new Set(saveRows.map((row) => row.video_id));
      list.forEach((video) => {
        video.saved = saved.has(video.id);
      });
    } catch {
      list.forEach((video) => {
        video.savesAvailable = false;
      });
    }
  }

  try {
    const blocked = await getBlockedUserIds();
    const commentRows = await inChunks(ids, async (chunk) =>
      rowsOf(await getDocs(query(collection(db, 'jump_video_comments'), where('video_id', 'in', chunk)))));
    const commentCounts = byVideo(commentRows.filter((r) => !blocked.has(String(r.user_id))));
    list.forEach((video) => {
      video.commentCount = commentCounts[video.id] || 0;
    });
  } catch {
    /* comments stay at 0 */
  }

  return list;
}

export async function toggleJumpVideoLike(videoId) {
  const session = await requireCloudUserSession();
  if (!useCloud()) throw new Error(t('err.offlineLike'));
  if (!videoId) throw new Error(t('err.videoNotFound'));
  const ref = doc(db, 'jump_video_likes', `${videoId}_${session.user.id}`);
  try {
    if ((await getDoc(ref)).exists()) {
      await deleteDoc(ref);
      return { liked: false };
    }
    await setDoc(ref, { video_id: String(videoId), user_id: session.user.id, created_at: serverTimestamp() });
    return { liked: true };
  } catch (err) {
    throw new Error(socialWriteError(err, t('err.likeFailed')));
  }
}

export async function toggleJumpVideoSave(videoId) {
  const session = await requireCloudUserSession();
  if (!useCloud()) throw new Error(t('err.offlineSave'));
  if (!videoId) throw new Error(t('err.videoNotFound'));
  const ref = doc(db, 'jump_video_saves', `${videoId}_${session.user.id}`);
  try {
    if ((await getDoc(ref)).exists()) {
      await deleteDoc(ref);
      return { saved: false };
    }
    await setDoc(ref, { video_id: String(videoId), user_id: session.user.id, created_at: serverTimestamp() });
    return { saved: true };
  } catch (err) {
    throw new Error(socialWriteError(err, t('err.saveFailed')));
  }
}

export async function getJumpVideoComments(videoId) {
  if (!videoId) return [];
  if (!useCloud()) return [];
  let rows;
  try {
    rows = rowsOf(await getDocs(query(collection(db, 'jump_video_comments'), where('video_id', '==', String(videoId)))));
  } catch (err) {
    throw new Error(socialWriteError(err, t('err.loadComments')));
  }
  rows.sort((a, b) => new Date(a.created_at || 0) - new Date(b.created_at || 0));
  const comments = withoutBlockedUsers(rows.map(normalizeVideoComment).filter(Boolean), await getBlockedUserIds());
  return attachCommentProfileAvatars(comments);
}

export async function addJumpVideoComment(videoId, text) {
  await requireCloudUserSession();
  const trimmed = String(text || '').trim();
  if (!trimmed) throw new Error(t('err.writeComment'));
  if (!useCloud()) throw new Error(t('err.offlineComment'));
  if (!videoId) throw new Error(t('err.videoNotFound'));
  try {
    // Through the Worker: it writes the comment and pushes the reel's owner.
    const row = await callWorkerApi('/api/reels/comment', { video_id: String(videoId), text: trimmed });
    return normalizeVideoComment(row);
  } catch (err) {
    throw new Error(socialWriteError(err, t('err.commentFailed')));
  }
}


export const UPLOAD_CANCELLED = 'UPLOAD_CANCELLED';

export function isUploadCancelled(err) {
  return err?.code === UPLOAD_CANCELLED || err?.name === UPLOAD_CANCELLED || err?.message === UPLOAD_CANCELLED;
}

function cancelledUploadError() {
  const err = new Error(UPLOAD_CANCELLED);
  err.code = UPLOAD_CANCELLED;
  err.name = UPLOAD_CANCELLED;
  return err;
}

/** PUT with upload progress; resolves to the response text. */
function xhrPutFile(url, file, { contentType, headers = {}, onProgress, signal } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(cancelledUploadError());
      return;
    }
    const xhr = new XMLHttpRequest();
    const onSignalAbort = () => xhr.abort();
    signal?.addEventListener('abort', onSignalAbort, { once: true });
    const cleanup = () => signal?.removeEventListener('abort', onSignalAbort);
    xhr.open('PUT', url);
    xhr.setRequestHeader('Content-Type', contentType || file.type || 'application/octet-stream');
    Object.entries(headers).forEach(([key, value]) => {
      if (value) xhr.setRequestHeader(key, value);
    });
    xhr.upload.onprogress = (event) => {
      if (!event.lengthComputable) return;
      onProgress?.({
        phase: 'upload',
        loaded: event.loaded,
        total: event.total || file.size,
        indeterminate: false,
      });
    };
    xhr.onload = () => {
      cleanup();
      if (xhr.status >= 200 && xhr.status < 300) {
        onProgress?.({
          phase: 'upload',
          loaded: file.size,
          total: file.size,
          indeterminate: false,
        });
        resolve(xhr.responseText);
        return;
      }
      let code = '';
      try {
        code = JSON.parse(xhr.responseText || '{}')?.error || '';
      } catch {
        /* not JSON */
      }
      const err = new Error(code || `upload ${xhr.status}`);
      err.status = xhr.status;
      err.statusCode = xhr.status;
      err.code = code;
      err.responseText = xhr.responseText;
      reject(err);
    };
    xhr.onerror = () => {
      cleanup();
      const err = new Error(VIDEO_ERR.network);
      err.network = true;
      reject(err);
    };
    xhr.onabort = () => {
      cleanup();
      reject(cancelledUploadError());
    };
    xhr.send(file);
  });
}


export async function addJumpVideo({ spotId, spotName, caption = '', file, onProgress, signal } = {}) {
  if (typeof window !== 'undefined') window.__sendersBusy = (window.__sendersBusy || 0) + 1;
  try {
    return await addJumpVideoInner({ spotId, spotName, caption, file, onProgress, signal });
  } finally {
    if (typeof window !== 'undefined') window.__sendersBusy = Math.max(0, (window.__sendersBusy || 1) - 1);
  }
}

/** Make a WebM playable on iOS before upload (see clearWebmAlphaFlag). */
async function sanitizeVideoForUpload(file) {
  if (videoContentType(file) !== 'video/webm' || typeof file?.slice !== 'function') return file;
  try {
    const headLen = Math.min(file.size, 256 * 1024);
    const head = new Uint8Array(await file.slice(0, headLen).arrayBuffer());
    if (!clearWebmAlphaFlag(head)) return file;
    const fixed = new Blob([head, file.slice(headLen)], { type: 'video/webm' });
    try {
      return new File([fixed], file.name || 'reel.webm', { type: 'video/webm' });
    } catch {
      fixed.name = file.name || 'reel.webm';
      return fixed;
    }
  } catch {
    return file;
  }
}

async function addJumpVideoInner({ spotId, spotName, caption = '', file, onProgress, signal } = {}) {
  file = await sanitizeVideoForUpload(file);
  const session = await requireCloudUserSession();
  if (!useCloud()) throw new Error(t('err.offlineUpload'));
  if (!session.user.id || !session.accessToken) throw new Error(t('err.signIn'));
  const resolvedName = String(spotName || '').trim();
  const resolvedId = String(spotId || '').trim() || (resolvedName ? `custom:${resolvedName}` : '');
  if (!resolvedName && !resolvedId) throw new Error(t('err.tagSpot'));
  const check = validateVideoFile(file, MAX_JUMP_VIDEO_BYTES);
  if (!check.ok) throw new Error(check.error);

  // 1. Bytes -> R2 through the Worker (it picks videos/<uid>/<uuid>.<ext>).
  logJumpPublish('storage-start', { bytes: file.size, spotId: resolvedId });
  let uploaded;
  try {
    uploaded = await uploadMedia('video', file, { onProgress, signal });
  } catch (uploadError) {
    if (isUploadCancelled(uploadError)) throw uploadError;
    logJumpPublish('storage-fail', { code: uploadError?.code || uploadError?.statusCode, message: uploadError?.message });
    if (uploadError?.status === 413 || uploadError?.code === 'too_large') throw new Error(t('err.videoTooBig'));
    if (uploadError?.status === 415 || uploadError?.code === 'bad_type') throw new Error(t('err.videoBadType'));
    if (uploadError?.code === 'media_not_configured') throw new Error(t('err.uploadUnavailable'));
    if (isPermissionWriteError(uploadError) || uploadError?.status === 403) throw new Error(VIDEO_ERR.forbidden);
    throw new Error(uploadErrorMessage(uploadError, file.size));
  }
  logJumpPublish('storage-ok', { bytes: file.size });

  const discard = () => callWorkerApi('/api/media/discard', { key: uploaded.key }).catch(() => {});
  if (signal?.aborted) {
    await discard();
    throw cancelledUploadError();
  }

  // 2. The reel document, written by the Worker (checks the object and the account).
  onProgress?.({ phase: 'save', loaded: 1, total: 1, indeterminate: false, cancelLocked: true });
  logJumpPublish('insert-start', { spotId: resolvedId });
  let data;
  try {
    data = await callWorkerApi('/api/reels/publish', {
      key: uploaded.key,
      spot_id: resolvedId,
      spot_name: resolvedName || 'ספוט',
      caption: String(caption || '').trim().slice(0, 200),
    });
  } catch (err) {
    logJumpPublish('insert-fail', { code: err?.code, message: err?.message });
    await discard();
    throw new Error(jumpVideoInsertError(err, t('err.videoSaveFailed')));
  }

  const published = normalizeJumpVideo(data);
  if (!published?.id || !published.videoUrl) {
    logJumpPublish('insert-empty');
    throw new Error(t('err.videoSaveFailed'));
  }
  logJumpPublish('published', { id: published.id });
  return published;
}

export function canManageJumpVideo(video, session) {
  if (!session?.user?.id || !video) return false;
  if (String(video.userId || '') === String(session.user.id)) return true;
  return isAdmin(session.profile, session.user);
}


export async function updateJumpVideo(videoId, { caption, spotId, spotName } = {}) {
  const session = await requireCloudUserSession();
  if (!useCloud()) throw new Error(t('err.offlineEdit'));
  if (!videoId) throw new Error(t('err.videoNotFound'));

  const existing = await getJumpVideoById(videoId);
  if (!existing) throw new Error(t('err.videoNotFound'));
  if (!canManageJumpVideo(existing, session)) {
    throw new Error(t('err.noEditPermission'));
  }
  const resolvedName = String(spotName || '').trim();
  const resolvedId = String(spotId || '').trim() || (resolvedName ? `custom:${resolvedName}` : '');
  if (!resolvedName && !resolvedId) throw new Error(t('err.tagSpot'));

  const patch = {
    caption: String(caption || '').trim().slice(0, 200),
    spot_id: resolvedId.slice(0, 200),
    spot_name: (resolvedName || 'ספוט').slice(0, 120),
  };

  const ref = doc(db, 'jump_videos', String(videoId));
  try {
    await updateDoc(ref, patch);
    return normalizeJumpVideo(fromDoc(await getDoc(ref)));
  } catch (err) {
    throw new Error(socialWriteError(err, t('err.editSaveFailed')));
  }
}

export async function deleteJumpVideo(videoId) {
  const session = await requireCloudUserSession();
  if (!useCloud()) throw new Error(t('err.offlineDelete'));
  if (!videoId) throw new Error(t('err.videoNotFound'));

  const existing = await getJumpVideoById(videoId);
  if (!existing) throw new Error(t('err.videoNotFound'));
  if (!canManageJumpVideo(existing, session)) {
    throw new Error(t('err.noDeletePermission'));
  }
  try {
    // The Worker removes the reel, its comments/likes/saves and the R2 file.
    await callWorkerApi('/api/reels/delete', { id: String(videoId) });
  } catch (err) {
    throw new Error(socialWriteError(err, t('err.videoDeleteFailed')));
  }
  return { id: videoId };
}

// ─── Admin users ───

async function requireAdminSession() {
  const session = await getSession();
  if (!session || !isAdmin(session.profile, session.user)) {
    throw new Error(t('err.notAdmin'));
  }
  return session;
}

export async function getAllUsers() {
  await requireAdminSession();

  if (useCloud()) {
    const [profiles, accounts] = await Promise.all([
      getDocs(collection(db, 'profiles')),
      getDocs(collection(db, 'accounts')).catch(() => null),
    ]);
    const accountById = Object.fromEntries((accounts ? rowsOf(accounts) : []).map((a) => [a.id, a]));
    return rowsOf(profiles)
      .map((p) => ({
        id: p.id,
        display_name: p.display_name,
        email: accountById[p.id]?.email || '',
        is_admin: p.is_admin === true,
        status: p.status,
        created_at: p.created_at,
        last_login_at: accountById[p.id]?.last_login_at || null,
      }))
      .sort((a, b) => String(a.display_name || '').localeCompare(String(b.display_name || '')));
  }

  ensureLocalInvitations();
  return read(LS_USERS).map(({ password, ...user }) => ({
    status: 'active',
    ...user,
  }));
}

export async function getAdminUserSummary() {
  const users = await getAllUsers();
  return {
    total: users.length,
    active: users.filter((u) => (u.status || 'active') === 'active').length,
    pending: users.filter((u) => u.status === 'pending').length,
    disabled: users.filter((u) => u.status === 'disabled').length,
    admins: users.filter((u) => u.is_admin).length,
  };
}

export async function updateUserRole(userId, makeAdmin) {
  invalidateSessionCache();
  const session = await requireAdminSession();
  if (userId === session.profile.id && !makeAdmin) {
    const users = await getAllUsers();
    const activeAdmins = users.filter((u) => u.is_admin && u.status !== 'disabled' && u.id !== userId);
    if (activeAdmins.length === 0) {
      throw new Error(t('err.lastAdminRemove'));
    }
  }

  if (useCloud()) {
    // Server-only role (profiles/{uid}/private/authority) + audit log, through the Worker.
    try {
      await callWorkerApi('/api/admin/users/role', { user_id: userId, admin: Boolean(makeAdmin) });
    } catch (err) {
      throw new Error(adminErrorMessage(err));
    }
    return getProfile(userId);
  }

  const users = read(LS_USERS);
  const user = users.find((u) => u.id === userId);
  if (!user) throw new Error(t('err.userNotFound'));
  user.is_admin = makeAdmin;
  write(LS_USERS, users);
  await logAudit('USER_ROLE_CHANGED', userId, makeAdmin ? 'promoted to admin' : 'demoted to user');
  return user;
}

/** Worker admin error codes -> UI text. */
function adminErrorMessage(err) {
  const code = String(err?.code || '');
  const map = {
    last_admin: t('err.lastAdmin'),
    cannot_disable_self: t('err.cannotDisableSelf'),
    cannot_delete_self: t('err.cannotDeleteSelf'),
    user_not_found: t('err.userNotFound'),
    forbidden: t('err.notAdmin'),
    not_approved: t('err.notAdmin'),
    network: t('err.noServer'),
  };
  return map[code] || (code ? t('err.actionFailedCode', { code }) : t('err.actionFailed'));
}

export async function updateUserStatus(userId, status) {
  invalidateSessionCache();
  const session = await requireAdminSession();
  if (userId === session.profile.id && status === 'disabled') {
    throw new Error(t('err.cannotDisableSelf'));
  }

  if (useCloud()) {
    // Approve / disable through the Worker: it also pushes "your account is approved" and audits.
    try {
      await callWorkerApi('/api/admin/users/status', { user_id: userId, status });
    } catch (err) {
      throw new Error(adminErrorMessage(err));
    }
    return getProfile(userId);
  }

  const users = read(LS_USERS);
  const user = users.find((u) => u.id === userId);
  if (!user) throw new Error(t('err.userNotFound'));
  if (user.is_admin && status === 'disabled') {
    const activeAdmins = users.filter((u) => u.is_admin && u.status !== 'disabled' && u.id !== userId);
    if (activeAdmins.length === 0) throw new Error(t('err.lastAdminDisable'));
  }
  user.status = status;
  write(LS_USERS, users);
  await logAudit(
    status === 'disabled' ? 'USER_DISABLED' : 'USER_REACTIVATED',
    userId,
    status
  );
  return user;
}

export async function deleteUser(userId) {
  const session = await requireAdminSession();
  if (!userId) throw new Error(t('err.userNotFound'));
  if (userId === session.profile.id) {
    throw new Error(t('err.cannotDeleteSelf'));
  }

  if (useCloud()) {
    try {
      await callWorkerApi('/api/admin/users/delete', { user_id: userId });
    } catch (err) {
      throw new Error(adminErrorMessage(err));
    }
    return { id: userId };
  }

  const users = read(LS_USERS);
  const idx = users.findIndex((u) => u.id === userId);
  if (idx === -1) throw new Error(t('err.userNotFound'));
  const [removed] = users.splice(idx, 1);
  if (removed?.is_admin) {
    const activeAdmins = users.filter((u) => u.is_admin && u.status !== 'disabled');
    if (activeAdmins.length === 0) {
      users.splice(idx, 0, removed);
      throw new Error(t('err.lastAdminDelete'));
    }
  }
  write(LS_USERS, users);
  const sessionLocal = read(LS_SESSION, null);
  if (sessionLocal?.userId === userId) write(LS_SESSION, null);
  await logAudit('USER_DELETED', userId, removed?.email || removed?.display_name || '');
  return { id: userId };
}

export async function getInvitations() {
  await requireAdminSession();

  if (useCloud()) {
    return rowsOf(await getDocs(collection(db, 'invitations'))).sort(byNewest());
  }

  return ensureLocalInvitations();
}

export async function addInvitation(email) {
  const session = await requireAdminSession();
  const normalized = email.toLowerCase().trim();
  if (!normalized) throw new Error(t('err.enterEmail'));

  const alreadyInvited = await isEmailInvited(normalized);
  const users = await getAllUsers();
  if (users.some((u) => (u.email || '').toLowerCase() === normalized)) {
    throw new Error(t('err.userExists'));
  }
  if (alreadyInvited) throw new Error(t('err.inviteExists'));

  const invite = {
    id: uid(),
    email: normalized,
    invited_by: session.profile.id,
    used_at: null,
    created_at: new Date().toISOString(),
  };

  if (useCloud()) {
    await setDoc(doc(db, 'invitations', invite.id), { ...invite, created_at: serverTimestamp() });
    await logAudit('INVITATION_CREATED', null, normalized);
    return invite;
  }

  const invitations = ensureLocalInvitations();
  invitations.unshift(invite);
  write(LS_INVITATIONS, invitations);
  await logAudit('INVITATION_CREATED', null, normalized);
  return invite;
}

export async function revokeInvitation(invitationId) {
  await requireAdminSession();

  if (useCloud()) {
    const ref = doc(db, 'invitations', String(invitationId));
    const row = fromDoc(await getDoc(ref).catch(() => null));
    await deleteDoc(ref);
    await logAudit('INVITATION_REVOKED', null, row?.email || invitationId);
    return;
  }

  const invitations = ensureLocalInvitations().filter((i) => i.id !== invitationId);
  write(LS_INVITATIONS, invitations);
  await logAudit('INVITATION_REVOKED', null, invitationId);
}

export async function getAuditLog(limit = 50) {
  await requireAdminSession();

  if (useCloud()) {
    return rowsOf(await getDocs(query(collection(db, 'audit_log'), orderBy('created_at', 'desc'), qLimit(limit))));
  }

  return read(LS_AUDIT_LOG, []).slice(0, limit);
}

export async function getUserStats(userId) {
  const jumps = await getJumps(userId);
  const visits = await getUserVisits(userId);
  const maxJumpHeight = jumps.length
    ? Math.max(...jumps.map((j) => j.height || 0))
    : 0;

  return {
    jumpsCount: jumps.length,
    visitsCount: visits.length,
    maxJumpHeight,
  };
}

// Labels in the current language (read when used).
function labelMap(prefix, keys) {
  const out = {};
  for (const k of keys) Object.defineProperty(out, k, { enumerable: true, get: () => t(`${prefix}.${k}`) });
  return Object.freeze(out);
}

export const REGION_LABELS = labelMap('region', ['north', 'center', 'south']);

export const ACCESSIBILITY_LABELS = labelMap('access', ['easy', 'medium', 'hard']);

export const ENTRY_LABELS = labelMap('entry', ['deep', 'shallow', 'unknown']);
