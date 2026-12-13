import { describe, it, expect } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import { toFields, fromFields, userRows, normalizeEmail, resolveProject } from '../scripts/lib/firebase-admin-rest.mjs';
import { approvalPlan } from '../scripts/users-approve.mjs';
import { provisionPlan, newUid } from '../scripts/users-preprovision.mjs';
import { summaryMarkdown } from '../scripts/users-list.mjs';

describe('user-admin scripts', () => {
  it('round-trips Firestore fields', () => {
    const d = new Date('2026-12-13T10:00:00Z');
    expect(fromFields(toFields({ a: 'x', b: true, c: 3, d }))).toEqual({ a: 'x', b: true, c: 3, d: d.toISOString() });
  });
  it('resolves .firebaserc aliases and validates emails', () => {
    expect(resolveProject('dev')).toBe('senders-aviz-dev');
    expect(resolveProject('prod')).toBe('senders-aviz');
    expect(normalizeEmail(' A@B.co ')).toBe('a@b.co');
    expect(() => normalizeEmail('nope')).toThrow();
  });
  it('approval of a regular user only sets status', () => {
    expect(approvalPlan({ status: 'pending', is_admin: false }, 'user', false)).toEqual([{ doc: 'profile', fields: { status: 'active' } }]);
    expect(approvalPlan({ status: 'active', is_admin: false }, 'user', false)).toEqual([]);
  });
  it('admin approval sets is_admin and superadmin authority', () => {
    expect(approvalPlan({ status: 'active', is_admin: false }, 'user', true)).toEqual([
      { doc: 'profile', fields: { is_admin: true } },
      { doc: 'authority', fields: { role: 'superadmin' } },
    ]);
    expect(approvalPlan({ status: 'active', is_admin: true }, 'superadmin', true)).toEqual([]);
  });
  it('pre-provision links the provider and creates active profile docs', () => {
    const now = new Date();
    const p = provisionPlan({ uid: 'u1', email: 'x@y.co', name: 'X', googleSub: '123', admin: true, now });
    expect(p.auth).toMatchObject({ localId: 'u1', emailVerified: true, providerUserInfo: [{ providerId: 'google.com', rawId: '123' }] });
    expect(p.docs.map((d) => d.path)).toEqual(['profiles/u1', 'accounts/u1', 'profiles/u1/private/authority']);
    expect(p.docs[0].fields).toMatchObject({ status: 'active', is_admin: true });
    expect(provisionPlan({ uid: 'u2', email: 'x@y.co', name: 'X', googleSub: '1', admin: false, now }).docs).toHaveLength(2);
    expect(newUid()).toMatch(/^[A-Za-z0-9]{28}$/);
  });
  it('user rows flag missing profiles; summary has emails + status only', () => {
    const rows = userRows([{ localId: 'a', email: 'a@b.co', providerUserInfo: [{ providerId: 'google.com' }], createdAt: '0' }, { localId: 'b', email: 'b@b.co' }], { a: { status: 'pending', is_admin: false } }, {});
    expect(rows.map((r) => r.status)).toEqual(['pending', 'NO_PROFILE']);
    const md = summaryMarkdown('p', rows);
    expect(md).toContain('| a@b.co | pending |');
    expect(md).not.toContain('google.com');
    expect(md).not.toContain('| a |');
  });
  // The workflow file is added separately (needs a token with the workflow scope); checked once present.
  it.skipIf(!existsSync('.github/workflows/users-admin.yml'))('workflow uses the approve-owners secrets and the [users-admin] marker', () => {
    const wf = readFileSync('.github/workflows/users-admin.yml', 'utf8');
    const ao = readFileSync('.github/workflows/approve-owners.yml', 'utf8');
    for (const s of ['FIREBASE_SERVICE_ACCOUNT_DEV', 'FIREBASE_SERVICE_ACCOUNT_PROD']) { expect(ao).toContain(s); expect(wf).toContain(s); }
    expect(wf).toContain("contains(github.event.head_commit.message, '[users-admin]')");
    expect(JSON.parse(readFileSync('ops/users-request.json', 'utf8')).action).toBe('list');
  });
});
