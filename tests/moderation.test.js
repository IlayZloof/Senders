import { describe, expect, it } from 'vitest';
import { withoutBlockedUsers, buildReportRow, REPORT_REASONS, REPORT_TARGET_TYPES } from '../js/data-guards.js';
import { reportTargetUrl } from '../js/data-guards.js';

describe('withoutBlockedUsers', () => {
  const items = [{ id: 1, userId: 'a' }, { id: 2, userId: 'b' }, { id: 3, user_id: 'b' }, { id: 4 }];
  it('drops items by blocked users, keeps the rest', () => {
    expect(withoutBlockedUsers(items, new Set(['b'])).map((i) => i.id)).toEqual([1, 4]);
  });
  it('is a no-op without blocks', () => {
    expect(withoutBlockedUsers(items, new Set())).toBe(items);
    expect(withoutBlockedUsers(null, new Set(['a']))).toEqual([]);
  });
});

describe('buildReportRow', () => {
  it('matches the reports table constraints (migration 025)', () => {
    expect(REPORT_TARGET_TYPES).toEqual(['spot', 'video', 'comment', 'user', 'post']);
    expect(REPORT_REASONS).toContain('sexual');
    const row = buildReportRow({ targetType: 'comment', targetId: ' c1 ', reason: 'hate', details: '  x ', context: { video_id: 'v1', empty: '' } });
    expect(row).toEqual({ target_type: 'comment', target_id: 'c1', target_user_id: null, reason: 'hate', details: 'x', context: { video_id: 'v1' } });
  });
  it('rejects bad input', () => {
    expect(() => buildReportRow({ targetType: 'planet', targetId: 'x', reason: 'spam' })).toThrow();
    expect(() => buildReportRow({ targetType: 'video', targetId: '', reason: 'spam' })).toThrow();
    expect(() => buildReportRow({ targetType: 'video', targetId: 'x', reason: 'boring' })).toThrow();
  });
  it('caps details and context', () => {
    const row = buildReportRow({ targetType: 'user', targetId: 'u', reason: 'other', details: 'x'.repeat(2000), context: { excerpt: 'y'.repeat(999) } });
    expect(row.details).toHaveLength(1000);
    expect(row.context.excerpt).toHaveLength(300);
  });
});

describe('reportTargetUrl', () => {
  it('links every target type to where the moderator can see it', () => {
    expect(reportTargetUrl({ target_type: 'spot', target_id: 's 1' })).toBe('spot.html?id=s%201');
    expect(reportTargetUrl({ target_type: 'video', target_id: 'v1' })).toBe('reels.html?v=v1');
    expect(reportTargetUrl({ target_type: 'comment', target_id: 'c1', context: { video_id: 'v1' } })).toBe('reels.html?v=v1');
    expect(reportTargetUrl({ target_type: 'user', target_id: 'u1' })).toBe('profile.html?user=u1');
    expect(reportTargetUrl({ target_type: 'post', target_id: 'p1', context: { spot_id: 's1' } })).toBe('spot.html?id=s1');
  });
});
