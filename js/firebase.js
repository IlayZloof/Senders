/**
 * Firebase (Auth + Firestore) for Senders, like Freestyle's src/auth/firebase.ts.
 *
 * The web-app config comes only from build-time VITE_FIREBASE_* variables (config/dev.env or
 * config/prod.env, public values, committed). Nothing is hard-coded, so a bundle can only carry the
 * Firebase project of its environment (scripts/check-env-bundle.mjs proves the other one is absent).
 * __MISSING_...__ placeholders count as "not configured": the app then runs in local mode.
 */
import { initializeApp } from 'firebase/app';
import {
  connectAuthEmulator,
  getAuth,
  indexedDBLocalPersistence,
  initializeAuth,
} from 'firebase/auth';
import { connectFirestoreEmulator, getFirestore } from 'firebase/firestore';
import { isNative } from './native/platform.js';

export function configured(value) {
  const v = String(value || '').trim();
  return v && !/^__[A-Z0-9_]+__$/.test(v) ? v : '';
}

/** The public Firebase web config, or null when this build has none (local mode). */
export function readFirebaseConfig(env = import.meta.env) {
  const config = {
    apiKey: configured(env.VITE_FIREBASE_API_KEY),
    authDomain: configured(env.VITE_FIREBASE_AUTH_DOMAIN),
    projectId: configured(env.VITE_FIREBASE_PROJECT_ID),
    appId: configured(env.VITE_FIREBASE_APP_ID),
    storageBucket: configured(env.VITE_FIREBASE_STORAGE_BUCKET) || undefined,
    messagingSenderId: configured(env.VITE_FIREBASE_MESSAGING_SENDER_ID) || undefined,
  };
  return config.apiKey && config.authDomain && config.projectId && config.appId ? config : null;
}

let app = null;
let auth = null;
let db = null;

/** Local emulators only in `vite` dev with VITE_FIREBASE_EMULATOR=1 (never in a build). */
const useEmulator = Boolean(import.meta.env.DEV) && import.meta.env.VITE_FIREBASE_EMULATOR === '1';

export function firebaseApp() {
  const config = readFirebaseConfig();
  if (!config) return null;
  if (!app) app = initializeApp(config);
  return app;
}

export function firebaseAuth() {
  const current = firebaseApp();
  if (!current) return null;
  if (!auth) {
    // iOS/Android app: no popup/redirect resolver (never resolves in a WebView; sign-in goes through
    // signInWithCredential, js/native/auth.js). The website keeps getAuth (popup + redirect).
    auth = isNative() ? initializeAuth(current, { persistence: indexedDBLocalPersistence }) : getAuth(current);
    if (useEmulator) connectAuthEmulator(auth, 'http://127.0.0.1:9099', { disableWarnings: true });
  }
  return auth;
}

export function firebaseDb() {
  const current = firebaseApp();
  if (!current) return null;
  if (!db) {
    db = getFirestore(current);
    if (useEmulator) connectFirestoreEmulator(db, '127.0.0.1', 8080);
  }
  return db;
}

/** Resolves once Firebase Auth restored the persisted session (or immediately without Firebase). */
let authReady = null;
export function waitForAuthReady() {
  const a = firebaseAuth();
  if (!a) return Promise.resolve(null);
  authReady ??= (typeof a.authStateReady === 'function' ? a.authStateReady() : Promise.resolve()).then(() => a.currentUser);
  return authReady.then(() => a.currentUser);
}
