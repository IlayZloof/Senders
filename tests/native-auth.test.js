import { describe, expect, it } from 'vitest';
import { nativeGoogleConfig, nativeAppleAvailable, randomNonce, sha256Hex } from '../js/native/auth.js';

describe('native auth config', () => {
  const env = { VITE_GOOGLE_WEB_CLIENT_ID: 'web.apps.googleusercontent.com', VITE_GOOGLE_IOS_CLIENT_ID: 'ios.apps.googleusercontent.com' };
  it('needs both client ids on iOS, the web one on Android', () => {
    expect(nativeGoogleConfig('ios', env)).toEqual({ webClientId: env.VITE_GOOGLE_WEB_CLIENT_ID, iosClientId: env.VITE_GOOGLE_IOS_CLIENT_ID });
    expect(nativeGoogleConfig('ios', { VITE_GOOGLE_WEB_CLIENT_ID: env.VITE_GOOGLE_WEB_CLIENT_ID })).toBeNull();
    expect(nativeGoogleConfig('android', { VITE_GOOGLE_WEB_CLIENT_ID: env.VITE_GOOGLE_WEB_CLIENT_ID })).toEqual({ webClientId: env.VITE_GOOGLE_WEB_CLIENT_ID, iosClientId: '' });
    expect(nativeGoogleConfig('web', env)).toBeNull();
  });
  it('treats __MISSING_ placeholders as not configured', () => {
    expect(nativeGoogleConfig('android', { VITE_GOOGLE_WEB_CLIENT_ID: '__MISSING_GOOGLE_WEB_CLIENT_ID__' })).toBeNull();
  });
  it('offers Apple only on iOS', () => {
    expect(nativeAppleAvailable('ios')).toBe(true);
    expect(nativeAppleAvailable('android')).toBe(false);
    expect(nativeAppleAvailable('web')).toBe(false);
  });
});

describe('nonce', () => {
  it('raw nonce is random hex, hash is sha256 hex', async () => {
    const a = randomNonce();
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(randomNonce()).not.toBe(a);
    expect(await sha256Hex('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });
});
