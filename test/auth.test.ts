import { describe, expect, it } from 'vitest';
import { alice, fakeRateLimit, setCookies, setup } from './helpers';
import { AUTH_REQUESTS_PER_MINUTE } from '../src/policy';

describe('health', () => {
  it('answers ok and is marked noindex / no-store', async () => {
    const { call } = setup();
    const res = await call('/api/health');
    expect(res.status).toBe(200);
    expect(res.headers.get('x-robots-tag')).toContain('noindex');
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('strict-transport-security')).toBe('max-age=31536000');
    expect(await res.json()).toEqual({ ok: true, environment: 'local', testMode: false });
  });
});

describe('request-code', () => {
  it('gives the same neutral answer for unknown emails and sends nothing', async () => {
    const { post, auth, directory } = setup();
    directory.people.push({ ...alice });

    const unknown = await post('/api/auth/request-code', { email: 'nobody@example.test' });
    const known = await post('/api/auth/request-code', { email: alice.email });

    expect(unknown.status).toBe(202);
    expect(known.status).toBe(202);
    expect(await unknown.json()).toEqual(await known.json());
    expect(auth.sent).toEqual([alice.email]);
  });

  it('creates the sign-in account for staff who have none yet, then sends the code', async () => {
    const { post, auth, directory } = setup();
    directory.admins.push({ id: 'staff-1', authUserId: null, email: 'helper@studio.example', role: 'assistant' });

    const res = await post('/api/auth/request-code', { email: 'helper@studio.example' });

    expect(res.status).toBe(202);
    expect(auth.users.has('helper@studio.example')).toBe(true);
    expect(auth.sent).toEqual(['helper@studio.example']);
  });

  it('does not send a code to a removed person', async () => {
    const { post, auth, directory } = setup();
    directory.people.push({ ...alice });
    directory.inactive.add(alice.id);
    const res = await post('/api/auth/request-code', { email: alice.email });
    expect(res.status).toBe(202);
    expect(auth.sent).toEqual([]);
  });

  it('caps code requests at 10 a day, logs the refusal, and resets next day', async () => {
    const { post, auth, directory, advance } = setup();
    directory.people.push({ ...alice });
    for (let i = 0; i < 12; i++) {
      const res = await post('/api/auth/request-code', { email: alice.email });
      expect(res.status).toBe(202); // always neutral
    }
    expect(auth.sent.length).toBe(10);
    expect(directory.logs.filter((l) => l.event === 'code_requested').length).toBe(10);
    expect(directory.logs.filter((l) => l.event === 'code_refused_cap').length).toBe(2);

    advance(24 * 60 * 60 * 1000);
    await post('/api/auth/request-code', { email: alice.email });
    expect(auth.sent.length).toBe(11);
  });

  it('rejects malformed emails and non-JSON writes', async () => {
    const { post, call } = setup();
    expect((await post('/api/auth/request-code', { email: 'not-an-email' })).status).toBe(400);
    const form = await call('/api/auth/request-code', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'email=a@b.test',
    });
    expect(form.status).toBe(415);
  });
});

describe('verify-code', () => {
  it('relinks a person whose record points at an old sign-in account', async () => {
    const { post, auth, directory } = setup();
    directory.people.push({ ...alice, authUserId: 'old-deleted-account' });
    auth.codes.set(alice.email, '123456');

    const res = await post('/api/auth/verify-code', { email: alice.email, code: '123456' });
    expect(res.status).toBe(200);
    expect(directory.people[0]!.authUserId).toBe(`user-${alice.email}`);
  });

  it('signs in with a correct code, sets httpOnly cookies, links the user, logs it', async () => {
    const { post, auth, directory } = setup();
    directory.people.push({ ...alice });
    auth.codes.set(alice.email, '123456');

    const res = await post('/api/auth/verify-code', { email: alice.email, code: '123456' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ role: 'client' });

    const cookies = setCookies(res);
    expect(cookies.some((c) => c.startsWith('trts_session=') && /HttpOnly/i.test(c))).toBe(true);
    expect(cookies.every((c) => /SameSite=Strict/i.test(c))).toBe(true);
    expect(cookies.every((c) => /Max-Age=1800/i.test(c))).toBe(true);
    expect(directory.people[0]!.authUserId).toBe(`user-${alice.email}`);
    expect(directory.logs.at(-1)!.event).toBe('signed_in');
  });

  it('refuses a wrong code and sets no cookie', async () => {
    const { post, auth, directory } = setup();
    directory.people.push({ ...alice });
    auth.codes.set(alice.email, '123456');
    const res = await post('/api/auth/verify-code', { email: alice.email, code: '000000' });
    expect(res.status).toBe(401);
    expect(setCookies(res)).toEqual([]);
  });

  it('refuses a correct code for someone who is no longer active', async () => {
    const { post, auth, directory } = setup();
    directory.people.push({ ...alice });
    directory.inactive.add(alice.id);
    auth.codes.set(alice.email, '123456');
    const res = await post('/api/auth/verify-code', { email: alice.email, code: '123456' });
    expect(res.status).toBe(401);
    expect(setCookies(res)).toEqual([]);
  });

  it('only accepts 6-digit codes', async () => {
    const { post } = setup();
    const res = await post('/api/auth/verify-code', { email: alice.email, code: 'abcdef' });
    expect(res.status).toBe(400);
  });
});

describe('sign-out', () => {
  it('clears both cookies', async () => {
    const { post } = setup();
    const res = await post('/api/auth/sign-out', {});
    expect(res.status).toBe(200);
    const cookies = setCookies(res).join(' ');
    expect(cookies).toContain('trts_session=;');
    expect(cookies).toContain('trts_refresh=;');
  });
});

describe('sign-in rate limit per visitor address', () => {
  it('refuses code requests and code checks past the limit, per address', async () => {
    const limiter = fakeRateLimit(AUTH_REQUESTS_PER_MINUTE);
    const { post, auth, directory } = setup({ env: { AUTH_RATE_LIMIT: limiter as unknown as RateLimit } });
    directory.people.push({ ...alice });
    const from = (ip: string) => ({ 'CF-Connecting-IP': ip });

    for (let i = 0; i < AUTH_REQUESTS_PER_MINUTE; i++) {
      expect((await post('/api/auth/request-code', { email: alice.email }, from('203.0.113.7'))).status).toBe(202);
    }
    const over = await post('/api/auth/request-code', { email: alice.email }, from('203.0.113.7'));
    expect(over.status).toBe(429);
    expect(await over.json()).toEqual({ error: 'too_many_requests' });
    const guess = await post('/api/auth/verify-code', { email: alice.email, code: '123456' }, from('203.0.113.7'));
    expect(guess.status).toBe(429);
    expect(auth.sent.length).toBe(AUTH_REQUESTS_PER_MINUTE);

    // Another address is not affected.
    expect((await post('/api/auth/request-code', { email: alice.email }, from('198.51.100.2'))).status).toBe(202);
  });

  it('does not count signed-in API calls or sign-out', async () => {
    const limiter = fakeRateLimit(AUTH_REQUESTS_PER_MINUTE);
    const { post, call } = setup({ env: { AUTH_RATE_LIMIT: limiter as unknown as RateLimit } });
    await post('/api/auth/sign-out', {});
    await call('/api/health');
    expect(limiter.keys.size).toBe(0);
  });
});
