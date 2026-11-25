import { describe, expect, it } from 'vitest';
import { alice, setCookies, setup } from './helpers';
import { testModeAllowed } from '../src/lib/testMode';
import { testEnv } from './helpers';

const KEY = 'a-long-test-key-for-previews-1234';
const PREVIEW = 'https://abc123-portal-web.someone.workers.dev';
const PORTAL = 'https://portal.example.test';
const owner = { id: 'a1', authUserId: 'user-owner@trts.example', email: 'owner@trts.example', role: 'owner' as const };

function testCookieFrom(res: Response): string {
  const c = setCookies(res).find((x) => x.startsWith('trts_test='));
  return c ? c.split(';')[0]! : '';
}

describe('testModeAllowed', () => {
  const env = { ...testEnv, ENVIRONMENT: 'uat', TEST_MODE_KEY: KEY };
  it('is on only for preview addresses with a long enough key, outside prod', () => {
    expect(testModeAllowed(env, `${PREVIEW}/api/me`)).toBe(true);
    expect(testModeAllowed(env, `${PORTAL}/api/me`)).toBe(false);
    expect(testModeAllowed(env, 'https://evil.example/api/me')).toBe(false);
    expect(testModeAllowed({ ...env, TEST_MODE_KEY: undefined }, `${PREVIEW}/api/me`)).toBe(false);
    expect(testModeAllowed({ ...env, TEST_MODE_KEY: 'short' }, `${PREVIEW}/api/me`)).toBe(false);
    expect(testModeAllowed({ ...env, ENVIRONMENT: 'prod' }, `${PREVIEW}/api/me`)).toBe(false);
  });
  it('stays off when the portal address itself is on workers.dev', () => {
    const e = { ...env, PORTAL_URL: PREVIEW };
    expect(testModeAllowed(e, `${PREVIEW}/api/me`)).toBe(false);
  });
});

describe('test mode sign-in', () => {
  const on = { ENVIRONMENT: 'uat', TEST_MODE_KEY: KEY };

  it('does not exist when the key is not set', async () => {
    const { post, directory } = setup({ env: { ENVIRONMENT: 'uat' } });
    directory.admins.push(owner);
    const res = await post(`${PREVIEW}/api/auth/test-sign-in`, { email: owner.email, key: KEY });
    expect(res.status).toBe(404);
  });

  it('does not exist on the portal address, even with the key set', async () => {
    const { post, call, directory } = setup({ env: on });
    directory.admins.push(owner);
    const res = await post(`${PORTAL}/api/auth/test-sign-in`, { email: owner.email, key: KEY });
    expect(res.status).toBe(404);
    const health = await (await call(`${PORTAL}/api/health`)).json();
    expect(health).toMatchObject({ testMode: false });
  });

  it('refuses a wrong key or an unknown email', async () => {
    const { post, directory } = setup({ env: on });
    directory.admins.push(owner);
    expect((await post(`${PREVIEW}/api/auth/test-sign-in`, { email: owner.email, key: 'wrong' })).status).toBe(401);
    expect((await post(`${PREVIEW}/api/auth/test-sign-in`, { email: 'nobody@x.example', key: KEY })).status).toBe(401);
  });

  it('signs an admin in with the second step done and a TEST MODE flag', async () => {
    const { post, call, directory } = setup({ env: on });
    directory.admins.push(owner);
    const health = await (await call(`${PREVIEW}/api/health`)).json();
    expect(health).toMatchObject({ testMode: true });

    const res = await post(`${PREVIEW}/api/auth/test-sign-in`, { email: owner.email, key: KEY });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ role: 'admin' });
    const cookie = testCookieFrom(res);
    expect(setCookies(res).find((x) => x.startsWith('trts_test='))).toMatch(/HttpOnly.*Secure.*SameSite=Strict/);

    const me = await call(`${PREVIEW}/api/me`, { headers: { Cookie: cookie } });
    expect(await me.json()).toEqual({
      role: 'admin',
      email: owner.email,
      needsSecondStep: false,
      staffRole: 'owner',
      testMode: true,
    });
    expect((await call(`${PREVIEW}/api/admin/ping`, { headers: { Cookie: cookie } })).status).toBe(200);
  });

  it('signs a client in, and clients still cannot reach admin routes', async () => {
    const { post, call, directory } = setup({ env: on });
    directory.people.push(alice);
    const res = await post(`${PREVIEW}/api/auth/test-sign-in`, { email: alice.email, key: KEY });
    expect(await res.json()).toEqual({ role: 'client' });
    const cookie = testCookieFrom(res);
    const me = await (await call(`${PREVIEW}/api/me`, { headers: { Cookie: cookie } })).json();
    expect(me).toMatchObject({ role: 'client', email: alice.email, testMode: true });
    expect((await call(`${PREVIEW}/api/admin/ping`, { headers: { Cookie: cookie } })).status).toBe(403);
  });

  it('ignores the test cookie on the portal address', async () => {
    const { post, call, directory } = setup({ env: on });
    directory.admins.push(owner);
    const cookie = testCookieFrom(await post(`${PREVIEW}/api/auth/test-sign-in`, { email: owner.email, key: KEY }));
    expect((await call(`${PORTAL}/api/me`, { headers: { Cookie: cookie } })).status).toBe(401);
  });

  it('ends every test session when the key is deleted or changed', async () => {
    const first = setup({ env: on });
    first.directory.admins.push(owner);
    const cookie = testCookieFrom(await first.post(`${PREVIEW}/api/auth/test-sign-in`, { email: owner.email, key: KEY }));

    const removed = setup({ env: { ENVIRONMENT: 'uat' } });
    removed.directory.admins.push(owner);
    expect((await removed.call(`${PREVIEW}/api/me`, { headers: { Cookie: cookie } })).status).toBe(401);

    const changed = setup({ env: { ENVIRONMENT: 'uat', TEST_MODE_KEY: `${KEY}-new` } });
    changed.directory.admins.push(owner);
    expect((await changed.call(`${PREVIEW}/api/me`, { headers: { Cookie: cookie } })).status).toBe(401);
  });

  it('locks out a removed person on the next request, and expires after 8 hours', async () => {
    const { post, call, directory, advance } = setup({ env: on });
    directory.people.push(alice);
    const cookie = testCookieFrom(await post(`${PREVIEW}/api/auth/test-sign-in`, { email: alice.email, key: KEY }));
    directory.inactive.add(alice.id);
    expect((await call(`${PREVIEW}/api/me`, { headers: { Cookie: cookie } })).status).toBe(403);

    directory.inactive.delete(alice.id);
    advance(8 * 60 * 60 * 1000 + 1000);
    expect((await call(`${PREVIEW}/api/me`, { headers: { Cookie: cookie } })).status).toBe(401);
  });

  it('sign-out clears the test cookie', async () => {
    const { post, directory } = setup({ env: on });
    directory.admins.push(owner);
    await post(`${PREVIEW}/api/auth/test-sign-in`, { email: owner.email, key: KEY });
    const out = await post(`${PREVIEW}/api/auth/sign-out`, {});
    expect(setCookies(out).join(' ')).toContain('trts_test=;');
  });
});
