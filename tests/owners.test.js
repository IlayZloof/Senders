import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { OWNER_EMAILS, isOwnerEmail, isVerifiedOwner } from '../js/owners.js';

function rulesOwnerList() {
  const rules = readFileSync('firestore.rules', 'utf8');
  const fn = /function isOwnerEmail\(\)\s*\{([\s\S]*?)\n\s*\}/.exec(rules);
  expect(fn, 'isOwnerEmail() in firestore.rules').toBeTruthy();
  const list = /in\s*\[([^\]]*)\]/.exec(fn[1]);
  return [...list[1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
}

describe('owner auto-approval list', () => {
  it('js/owners.js and firestore.rules isOwnerEmail() list the same emails', () => {
    expect([...rulesOwnerList()].sort()).toEqual([...OWNER_EMAILS].sort());
  });

  it('rules require a verified email', () => {
    const rules = readFileSync('firestore.rules', 'utf8');
    expect(rules).toMatch(/function isOwnerEmail\(\)[\s\S]*?email_verified', false\) == true/);
  });

  it('wrangler AUTO_APPROVE_EMAILS matches the list; OWNER_EMAILS (superadmin) is ilay only', () => {
    const cfg = readFileSync('wrangler.jsonc', 'utf8');
    const auto = [...cfg.matchAll(/"AUTO_APPROVE_EMAILS":\s*"([^"]*)"/g)].map((m) => m[1].split(',').sort());
    expect(auto.length).toBe(2);
    for (const list of auto) expect(list).toEqual([...OWNER_EMAILS].sort());
    const owners = [...cfg.matchAll(/"OWNER_EMAILS":\s*"([^"]*)"/g)].map((m) => m[1]);
    expect(owners).toEqual(['ilay.zloof@gmail.com', 'ilay.zloof@gmail.com']);
  });

  it('matches case-insensitively and needs emailVerified', () => {
    expect(isOwnerEmail(' AvizAviz@gmail.com ')).toBe(true);
    expect(isOwnerEmail('someone@gmail.com')).toBe(false);
    expect(isVerifiedOwner({ email: 'ilay.zloof@gmail.com', emailVerified: true })).toBe(true);
    expect(isVerifiedOwner({ email: 'ilay.zloof@gmail.com', emailVerified: false })).toBe(false);
    expect(isVerifiedOwner(null)).toBe(false);
  });
});
