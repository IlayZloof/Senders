/**
 * Native (Capacitor iOS/Android) vs website helpers. docs/native-apps.md
 *
 * In the app the page origin is capacitor://localhost (iOS) or https://localhost (Android), so
 * anything that must reach the real site (the Worker's /api/*, share links, auth e-mail redirects)
 * goes through appOrigin()/apiUrl(), which use VITE_APP_ORIGIN (config/<env>.env) in the app and
 * the current origin on the website.
 */
import { Capacitor } from '@capacitor/core';

export function isNative() {
  try {
    return Capacitor.isNativePlatform();
  } catch {
    return false;
  }
}

/** 'ios' | 'android' | 'web' */
export function nativePlatform() {
  if (!isNative()) return 'web';
  try {
    return Capacitor.getPlatform();
  } catch {
    return 'web';
  }
}

function configuredOrigin() {
  return String(import.meta.env.VITE_APP_ORIGIN || '').replace(/\/+$/, '');
}

/** Public website origin: VITE_APP_ORIGIN in the app, location.origin on the web. */
export function appOrigin() {
  if (isNative()) return configuredOrigin();
  return window.location.origin;
}

/** URL for a Worker endpoint ('/api/...'): relative on the web, absolute in the app. */
export function apiUrl(path) {
  const p = String(path || '');
  if (!isNative()) return p;
  return `${configuredOrigin()}${p.startsWith('/') ? p : `/${p}`}`;
}

/** Absolute public URL for a site path (share links, e-mail redirects). */
export function publicUrl(path) {
  const p = String(path || '');
  return `${appOrigin()}${p.startsWith('/') ? p : `/${p}`}`;
}
