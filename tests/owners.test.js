import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { OWNER_EMAILS, isOwnerEmail, isVerifiedOwner } from '../js/owners.js';
import { parseEmailList, ownerEntries, APPROVE_FILE, ADMIN_FILE } from '../scripts/approve-owners.mjs';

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

describe('approve-owners email files (ops/*.txt)', () => {
  it('parses one email per line, # comments, blanks, case and duplicates', () => {
    expect(parseEmailList('# c\n\n A@B.co # x\na@b.co\nc@d.io\n')).toEqual(['a@b.co', 'c@d.io']);
    expect(() => parseEmailList('a@b.co c@d.io')).toThrow(/line 1/);
    expect(() => parseEmailList('not-an-email')).toThrow(/line 1/);
  });

  it('admins are approved too and flagged', () => {
    expect(ownerEntries(['a@b.co'], ['c@d.io'])).toEqual([
      { email: 'a@b.co', n: 1, admin: false },
      { email: 'c@d.io', n: 2, admin: true },
    ]);
  });

  it('the committed files parse', () => {
    expect(parseEmailList(readFileSync(APPROVE_FILE, 'utf8')).length).toBeGreaterThan(0);
    expect(parseEmailList(readFileSync(ADMIN_FILE, 'utf8')).length).toBeGreaterThan(0);
  });
});
