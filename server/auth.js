/**
 * Firebase ID token verification (same as Freestyle's worker/auth.ts): RS256 against Google's
 * securetoken JWKS, issuer https://securetoken.google.com/<project>, audience <project>.
 */
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { HttpError, bearerToken } from './http.js';

const JWKS_URL = 'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com';
let jwks = null;

export function resetJwksCache() {
  jwks = null;
}

/** Decoded token, or null when missing / invalid / for another project. */
export async function verifyFirebaseToken(token, projectId) {
  if (!projectId || !token) return null;
  jwks ??= createRemoteJWKSet(new URL(JWKS_URL));
  try {
    const { payload } = await jwtVerify(token, jwks, {
      issuer: `https://securetoken.google.com/${projectId}`,
      audience: projectId,
      clockTolerance: 60,
    });
    if (typeof payload.sub !== 'string' || !payload.sub) return null;
    return payload;
  } catch {
    return null;
  }
}

/** The verified caller of an authenticated endpoint; throws 401. */
export async function requireToken(request, projectId) {
  const token = await verifyFirebaseToken(bearerToken(request), projectId);
  if (!token) throw new HttpError(401, 'unauthenticated');
  return token;
}
