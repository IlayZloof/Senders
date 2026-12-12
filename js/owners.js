/**
 * Owner accounts that are approved automatically at sign-up (no admin needed), as long as the
 * sign-in email is verified. The same list is hardcoded in firestore.rules (isOwnerEmail()), which is
 * what actually enforces it; tests/owners.test.js checks that both lists match.
 *
 * Owners only get status 'active' from the client. The admin role (profiles/{uid}/private/authority)
 * stays server-only (Worker: OWNER_EMAILS = superadmin, AUTO_APPROVE_EMAILS = active).
 */
export const OWNER_EMAILS = Object.freeze(['ilay.zloof@gmail.com', 'avizaviz@gmail.com']);

export function isOwnerEmail(email) {
  return OWNER_EMAILS.includes(String(email || '').trim().toLowerCase());
}

/** An owner whose email is verified: may create / flip their own profile to 'active'. */
export function isVerifiedOwner(user) {
  return Boolean(user && user.emailVerified === true && isOwnerEmail(user.email));
}
