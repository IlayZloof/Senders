import { readFileSync } from 'fs';
import { describe, expect, it } from 'vitest';
import { indexableHeaders, isNoindex, robotsMetaHtml, robotsTxt } from '../vite.config.js';

const page = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const headers = readFileSync(new URL('../public/_headers', import.meta.url), 'utf8');

describe('indexing per environment', () => {
  it('config files: prod indexable, dev noindex', () => {
    const read = (n) => readFileSync(new URL(`../config/${n}.env`, import.meta.url), 'utf8');
    expect(read('prod')).toMatch(/^VITE_NOINDEX=false$/m);
    expect(read('dev')).toMatch(/^VITE_NOINDEX=true$/m);
    expect(isNoindex({ VITE_NOINDEX: 'true' })).toBe(true);
    expect(isNoindex({})).toBe(false);
  });

  it('dev keeps the robots meta on every page', () => {
    expect(robotsMetaHtml(page, { noindex: true, file: '/x/index.html' })).toBe(page);
  });

  it('prod removes the meta from public pages only', () => {
    expect(robotsMetaHtml(page, { noindex: false, file: '/x/index.html' })).not.toMatch(/name="robots"/);
    expect(robotsMetaHtml(page, { noindex: false, file: '/x/admin.html' })).toMatch(/name="robots"/);
  });

  it('prod drops the global X-Robots-Tag but keeps other headers', () => {
    const out = indexableHeaders(headers);
    expect(headers).toMatch(/X-Robots-Tag/);
    expect(out).not.toMatch(/X-Robots-Tag/);
    expect(out).toMatch(/\/sw\.js\n\s+Cache-Control: no-cache/);
  });

  it('robots.txt', () => {
    expect(robotsTxt(true)).not.toMatch(/Disallow: \/$/m);
    expect(robotsTxt(false)).toMatch(/Disallow: \/admin/);
  });
});
