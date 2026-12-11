import { describe, expect, it } from 'vitest';
// @ts-expect-error plain JS script, also run by the scheduled workflow
import { buildQuery, classify, FAILED_PER_ADDRESS, inCidr } from '../scripts/watch-direct-auth.mjs';

const ranges = ['173.245.48.0/20', '104.16.0.0/13', '2606:4700::/32', '2a06:98c0::/29'];
const row = (ip: string, status = '200', path = '/auth/v1/verify', method = 'POST') => ({ ip, status, path, method });

describe('watch for direct Supabase Auth calls', () => {
  it('knows which addresses are inside a range, IPv4 and IPv6', () => {
    expect(inCidr('104.16.5.9', '104.16.0.0/13')).toBe(true);
    expect(inCidr('104.24.0.1', '104.16.0.0/13')).toBe(false);
    expect(inCidr('2606:4700:10::6814:1', '2606:4700::/32')).toBe(true);
    expect(inCidr('2606:4701::1', '2606:4700::/32')).toBe(false);
    expect(inCidr('2a06:98c1::1', '2a06:98c0::/29')).toBe(true); // /29 spans 2a06:98c0 to 2a06:98c7
    expect(inCidr('not an address', '104.16.0.0/13')).toBe(false);
    expect(inCidr('104.16.5.9', '2606:4700::/32')).toBe(false);
  });

  it('is quiet when every call comes from Cloudflare (the Worker)', () => {
    const r = classify([row('104.16.5.9'), row('2606:4700::1'), row('173.245.50.1', '401')], ranges);
    expect(r.outside).toEqual([]);
    expect(r.fromCloudflare).toBe(3);
  });

  it('reports an address outside Cloudflare, with what it called', () => {
    const r = classify([row('104.16.5.9'), row('203.0.113.7'), row('203.0.113.7', '400', '/auth/v1/token')], ranges);
    expect(r.outside).toEqual([{ ip: '203.0.113.7', calls: 2, paths: ['POST /auth/v1/token', 'POST /auth/v1/verify'] }]);
  });

  it('flags many failed calls from one outside address as guessing', () => {
    const rows = Array.from({ length: FAILED_PER_ADDRESS }, () => row('203.0.113.7', '403'));
    expect(classify(rows, ranges).noisy).toEqual([{ ip: '203.0.113.7', failed: FAILED_PER_ADDRESS }]);
    expect(classify(rows.slice(1), ranges).noisy).toEqual([]);
  });

  it('counts grouped rows by their n, so one row can stand for many calls', () => {
    const r = classify([{ ...row('104.16.5.9'), n: '40' }, { ...row('203.0.113.7', '403'), n: '25' }], ranges);
    expect(r.fromCloudflare).toBe(40);
    expect(r.total).toBe(65);
    expect(r.outside[0].calls).toBe(25);
    expect(r.noisy).toEqual([{ ip: '203.0.113.7', failed: 25 }]);
  });

  it('skips allowed addresses and rows without an address', () => {
    const r = classify([row('203.0.113.7'), row('')], ranges, ['203.0.113.7']);
    expect(r.outside).toEqual([]);
  });

  it('asks only for sign-in paths, never the admin or health ones', () => {
    const q = buildQuery();
    expect(q).toContain("source = 'edge_logs'");
    expect(q).toContain('verify|token|otp');
    expect(q).not.toContain('admin');
    expect(q).toContain('group by path, method, ip, org, status'); // keeps a busy day under the 1000-row limit
  });
});
