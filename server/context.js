/**
 * Who is calling and what the Worker can reach (Freestyle worker/index.ts requireAuth + roles.ts).
 *
 * Worker configuration (docs/native-apps.md "Worker secrets"):
 *   FIREBASE_SERVICE_ACCOUNT_JSON  secret: service account of THIS environment's Firebase project
 *   FIREBASE_PROJECT_ID            var: senders-aviz (prod) / senders-aviz-dev (dev); must match the service account
 *   OWNER_EMAILS                   var: verified emails that are always admins (superadmin), e.g. ilay.zloof@gmail.com
 *   AUTO_APPROVE_EMAILS            var: verified emails approved ('active') at sign-up without an admin
 *                                  (not admins); same list as js/owners.js / firestore.rules isOwnerEmail()
 */
import { requireToken } from './auth.js';
import { HttpError } from './http.js';
import { getDocument, parseServiceAccount } from './firestore.js';

export function serviceAccount(env) {
  return parseServiceAccount(env?.FIREBASE_SERVICE_ACCOUNT_JSON);
}

/**
 * The service account and project, or 503. If FIREBASE_PROJECT_ID and the service account disagree
 * (the wrong key on this Worker), refuse: users of one project would read/write the other's data.
 */
export function requireBackend(env) {
  const sa = serviceAccount(env);
  if (!sa) throw new HttpError(503, 'not_configured', 'FIREBASE_SERVICE_ACCOUNT_JSON is not set');
  // Explicit per environment (wrangler.jsonc): an unset project never falls back to the key's project.
  const configured = String(env?.FIREBASE_PROJECT_ID || '').trim();
  if (!configured) throw new HttpError(503, 'project_not_configured');
  if (configured !== sa.project_id) throw new HttpError(503, 'project_mismatch');
  return { sa, projectId: sa.project_id };
}

export function ownerEmails(env) {
  return String(env?.OWNER_EMAILS || '').split(',').map((e) => e.trim().toLowerCase()).filter(Boolean);
}

/** A verified email listed in OWNER_EMAILS: always an active admin (never stored in rules). */
export function isOwnerToken(token, env) {
  if (token?.email_verified !== true || !token.email) return false;
  return ownerEmails(env).includes(String(token.email).toLowerCase());
}

/** A verified email listed in AUTO_APPROVE_EMAILS (or OWNER_EMAILS): approved at sign-up. */
export function isAutoApproveToken(token, env) {
  if (token?.email_verified !== true || !token.email) return false;
  const email = String(token.email).toLowerCase();
  const list = String(env?.AUTO_APPROVE_EMAILS || '').split(',').map((e) => e.trim().toLowerCase()).filter(Boolean);
  return list.includes(email) || ownerEmails(env).includes(email);
}

export const ADMIN_ROLES = ['admin', 'superadmin'];

export async function storedRole(sa, uid) {
  const authority = await getDocument(sa, `profiles/${uid}/private/authority`);
  return ADMIN_ROLES.includes(authority?.role) ? authority.role : 'user';
}

/** Signed-in caller: { sa, uid, token, owner }. */
export async function requireCaller(request, env) {
  const { sa, projectId } = requireBackend(env);
  const token = await requireToken(request, projectId);
  return { sa, uid: token.sub, token, owner: isOwnerToken(token, env) };
}

/** Caller with an approved (status 'active') profile; owners always pass. 403 otherwise. */
export async function requireApproved(request, env) {
  const ctx = await requireCaller(request, env);
  const profile = await getDocument(ctx.sa, `profiles/${ctx.uid}`);
  if (!ctx.owner && profile?.status !== 'active') throw new HttpError(403, 'not_approved');
  return { ...ctx, profile };
}

/** Active admin: owner, or stored role admin/superadmin with an active profile. */
export async function requireAdmin(request, env) {
  const ctx = await requireApproved(request, env);
  const role = ctx.owner ? 'superadmin' : await storedRole(ctx.sa, ctx.uid);
  if (!ADMIN_ROLES.includes(role)) throw new HttpError(403, 'forbidden');
  return { ...ctx, role };
}

export function auditWrite(actorUid, action, targetUserId, details) {
  const id = crypto.randomUUID();
  return {
    path: `audit_log/${id}`,
    data: { id, admin_user_id: actorUid, action, target_user_id: targetUserId || null, details: String(details || '').slice(0, 1000), created_at: new Date() },
    exists: false,
  };
}
