/**
 * THE client list of owner accounts that are approved automatically at sign-up (no admin needed), as
 * long as the sign-in email is verified. No other client file may hardcode it. Copies that must stay
 * equal (tests/owners.test.js fails otherwise): firestore.rules isOwnerEmail() (what actually enforces
 * it) and wrangler.jsonc AUTO_APPROVE_EMAILS (prod + env.dev). How to add an owner:
 * docs/native-apps.md "Owners and admins".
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
