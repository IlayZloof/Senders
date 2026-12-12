/**
 * Native Google and Sign in with Apple for the iOS/Android app (docs/native-apps.md "Sign-in").
 * A web OAuth redirect cannot come back into a Capacitor WebView, so the OS sign-in
 * (@capgo/capacitor-social-login) returns an ID token and Firebase signs in with it
 * (signInWithCredential in js/store.js). Same pattern as the Freestyle app.
 *
 * Nonce (Apple): a random raw nonce; its SHA-256 (hex) goes to Apple, which puts it in the ID token;
 * the raw nonce goes to Firebase in the credential, which hashes it and compares.
 *
 * Only loaded with a dynamic import() when isNative(): the website never runs it.
 */
import { SocialLogin } from '@capgo/capacitor-social-login';
import { GoogleAuthProvider, OAuthProvider } from 'firebase/auth';
import { nativePlatform } from './platform.js';

const configured = (v) => {
  const s = String(v || '').trim();
  return s && !/^__[A-Z0-9_]+__$/.test(s) ? s : '';
};

/** Google client ids for this platform, or null when native Google sign-in is not set up. */
export function nativeGoogleConfig(platform = nativePlatform(), env = import.meta.env) {
  const webClientId = configured(env.VITE_GOOGLE_WEB_CLIENT_ID);
  const iosClientId = configured(env.VITE_GOOGLE_IOS_CLIENT_ID);
  if (platform === 'ios') return webClientId && iosClientId ? { webClientId, iosClientId } : null;
  if (platform === 'android') return webClientId ? { webClientId, iosClientId: '' } : null;
  return null;
}

export function nativeAppleAvailable(platform = nativePlatform()) {
  return platform === 'ios';
}

export function randomNonce(bytes = 32) {
  const arr = new Uint8Array(bytes);
  crypto.getRandomValues(arr);
  return Array.from(arr, (b) => b.toString(16).padStart(2, '0')).join('');
}

export async function sha256Hex(text) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

function coded(code, cause) {
  const err = new Error(code);
  err.code = code;
  if (cause) err.cause = cause;
  return err;
}

function mapError(err) {
  const code = err && typeof err === 'object' && 'code' in err ? String(err.code) : '';
  const message = err instanceof Error ? err.message : String(err);
  if (code === 'USER_CANCELLED' || /cancel/i.test(message)) return coded('native_cancelled', err);
  if (/network/i.test(message)) return coded('native_network', err);
  return err;
}

let ready = null;
function initialize() {
  ready ??= (async () => {
    const google = nativeGoogleConfig();
    await SocialLogin.initialize({
      ...(google
        ? {
            google: {
              webClientId: google.webClientId || undefined,
              iOSClientId: google.iosClientId || undefined,
              iOSServerClientId: google.webClientId || undefined,
              mode: 'online',
            },
          }
        : {}),
      // Sign in with Apple uses the OS (AuthenticationServices) on iOS; no client id or redirect.
      ...(nativeAppleAvailable() ? { apple: {} } : {}),
    });
  })().catch((err) => {
    ready = null;
    throw err;
  });
  return ready;
}

/** Native Google account picker -> Firebase credential. */
export async function googleCredential() {
  if (!nativeGoogleConfig()) throw coded('native_google_not_configured');
  let result;
  try {
    await initialize();
    ({ result } = await SocialLogin.login({
      provider: 'google',
      options: { forcePrompt: true },
    }));
    if (result?.responseType && result.responseType !== 'online') throw coded('native_missing_id_token');
    if (!result?.idToken) throw coded('native_missing_id_token');
  } catch (err) {
    throw mapError(err);
  }
  return GoogleAuthProvider.credential(result.idToken, result.accessToken?.token || result.accessToken || null);
}

/**
 * Sign in with Apple (iOS) -> Firebase credential. Apple sends the user's name only on the very first
 * sign-in and never in the ID token, so it is returned for the caller to store on the profile.
 * authorizationCode is used by account deletion to revoke the Apple token (revokeAccessToken).
 */
export async function appleCredential() {
  if (!nativeAppleAvailable()) throw coded('native_apple_unavailable');
  const rawNonce = randomNonce();
  let result;
  try {
    await initialize();
    ({ result } = await SocialLogin.login({
      provider: 'apple',
      options: { scopes: ['email', 'name'], nonce: await sha256Hex(rawNonce) },
    }));
    if (!result?.idToken) throw coded('native_missing_id_token');
  } catch (err) {
    throw mapError(err);
  }
  const credential = new OAuthProvider('apple.com').credential({ idToken: result.idToken, rawNonce });
  const name = [result.profile?.givenName, result.profile?.familyName].filter(Boolean).join(' ').trim();
  return { credential, name, authorizationCode: result.authorizationCode || '' };
}

/** Forget the native Google session so the next sign-in shows the account picker. */
export async function nativeSignOut() {
  if (!nativeGoogleConfig()) return;
  try {
    await initialize();
    await SocialLogin.logout({ provider: 'google' });
  } catch {
    /* not signed in natively */
  }
}
