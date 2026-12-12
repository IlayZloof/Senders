/**
 * Push notifications in the iOS/Android app (docs/native-apps.md "Push").
 *
 * @capacitor/push-notifications registers the device: Android returns an FCM registration token,
 * iOS returns the APNs device token. Both go to the Worker (POST /api/push/register), which turns
 * the APNs token into an FCM token, so every message is sent with FCM HTTP v1.
 *
 * Off unless VITE_PUSH_ENABLED=true (config/<env>.env): Android needs google-services.json in the
 * build (CI writes it from GOOGLE_SERVICES_JSON_*), otherwise registering would fail natively.
 * Only loaded with a dynamic import() in the app.
 */
import { PushNotifications } from '@capacitor/push-notifications';
import { isNative, nativePlatform } from './platform.js';

const TOKEN_KEY = 'senders_push_token';
const REGISTERED_KEY = 'senders_push_registered'; // `${userId}:${token}` last sent to the Worker

export function pushEnabled(env = import.meta.env) {
  return String(env.VITE_PUSH_ENABLED || '') === 'true';
}

export function appIdForEnv(env = import.meta.env) {
  return env.VITE_ENV === 'prod' ? 'co.aviz.senders' : 'co.aviz.senders.dev';
}

/** Only in-app relative paths from a notification are followed. */
export function safeTarget(url) {
  const u = String(url || '').trim();
  if (!u || u.startsWith('//') || /^[a-z][a-z0-9+.-]*:/i.test(u) || u.includes('..')) return '';
  return u.startsWith('/') ? u : `/${u}`;
}

let started = false;

/**
 * Ask for permission (once; iOS shows the system prompt) and register this device for the
 * signed-in user. Safe to call on every page load.
 */
export async function initPush({ userId, sendToken }) {
  if (started || !isNative() || !pushEnabled() || !userId) return;
  started = true;
  try {
    let perm = await PushNotifications.checkPermissions();
    if (perm.receive === 'prompt' || perm.receive === 'prompt-with-rationale') {
      perm = await PushNotifications.requestPermissions();
    }
    if (perm.receive !== 'granted') return;

    await PushNotifications.addListener('registration', async ({ value }) => {
      const token = String(value || '');
      if (!token) return;
      try {
        localStorage.setItem(TOKEN_KEY, token);
        if (localStorage.getItem(REGISTERED_KEY) === `${userId}:${token}`) return;
      } catch {
        /* ignore */
      }
      const platform = nativePlatform();
      try {
        const res = await sendToken({
          token,
          platform,
          kind: platform === 'ios' ? 'apns' : 'fcm',
          app_id: appIdForEnv(),
        });
        try {
          localStorage.setItem(REGISTERED_KEY, `${userId}:${token}`);
          if (res?.token) localStorage.setItem(`${TOKEN_KEY}_fcm`, res.token);
        } catch {
          /* ignore */
        }
      } catch {
        /* retried on the next app start */
      }
    });
    await PushNotifications.addListener('registrationError', () => {});
    await PushNotifications.addListener('pushNotificationActionPerformed', ({ notification }) => {
      const target = safeTarget(notification?.data?.url);
      if (target) window.location.href = target;
    });
    await PushNotifications.register();
  } catch {
    started = false;
  }
}

/**
 * Sign-out: forget this device for the account. `forget(token)` deletes push_tokens/{sha256(token)}
 * (Firestore rules: owner-only delete); see forgetPushToken in js/store.js.
 */
export async function unregisterPushToken(forget) {
  let fcmToken = '';
  try {
    fcmToken = localStorage.getItem(`${TOKEN_KEY}_fcm`) || '';
    localStorage.removeItem(REGISTERED_KEY);
  } catch {
    /* ignore */
  }
  if (typeof forget === 'function' && fcmToken) {
    await forget(fcmToken).catch(() => {});
  }
  try {
    await PushNotifications.unregister();
  } catch {
    /* not registered */
  }
}
