import { describe, expect, it } from 'vitest';
import { alice, setCookies, setup, testEnv } from './helpers';
import { testModeAllowed } from '../src/lib/testMode';

const LOCAL = 'http://localhost:8787';
const PREVIEW = 'https://abc123-portal-web.someone.workers.dev';
const PORTAL = 'https://portal.example.test';
const owner = { id: 'a1', authUserId: 'user-owner@trts.example', email: 'owner@trts.example', role: 'owner' as const };
const on = { ENVIRONMENT: 'local', TEST_MODE: 'on' };

function testCookieFrom(res: Response): string {
  const c = setCookies(res).find((x) => x.startsWith('trts_test='));
  return c ? c.split(';')[0]! : '';
}

describe('testModeAllowed', () => {
  const env = { ...testEnv, ...on };
  it('is on only locally, on localhost, with TEST_MODE=on', () => {
    expect(testModeAllowed(env, `${LOCAL}/api/me`)).toBe(true);
    expect(testModeAllowed(env, 'http://127.0.0.1:5173/api/me')).toBe(true);
    expect(testModeAllowed(env, `${PREVIEW}/api/me`)).toBe(false);
    expect(testModeAllowed(env, `${PORTAL}/api/me`)).toBe(false);
    expect(testModeAllowed({ ...env, TEST_MODE: undefined }, `${LOCAL}/api/me`)).toBe(false);
    expect(testModeAllowed({ ...env, TEST_MODE: 'yes' }, `${LOCAL}/api/me`)).toBe(false);
    for (const e of ['dev', 'uat', 'prod']) expect(testModeAllowed({ ...env, ENVIRONMENT: e }, `${LOCAL}/api/me`)).toBe(false);
  });
});

describe('test mode sign-in', () => {
  it('does not exist without TEST_MODE=on', async () => {
    const { post, directory } = setup({ env: { ENVIRONMENT: 'local' } });
    directory.admins.push(owner);
    expect((await post(`${LOCAL}/api/auth/test-sign-in`, { email: owner.email })).status).toBe(404);
  });

  it('does not exist on a deployed environment, even with TEST_MODE=on', async () => {
    for (const ENVIRONMENT of ['dev', 'uat', 'prod']) {
      const { post, call, directory } = setup({ env: { ENVIRONMENT, TEST_MODE: 'on' } });
      directory.admins.push(owner);
      expect((await post(`${PREVIEW}/api/auth/test-sign-in`, { email: owner.email })).status).toBe(404);
      expect((await post(`${PORTAL}/api/auth/test-sign-in`, { email: owner.email })).status).toBe(404);
      expect(await (await call(`${PORTAL}/api/health`)).json()).toMatchObject({ testMode: false });
    }
  });

  it('refuses an unknown email', async () => {
    const { post } = setup({ env: on });
    expect((await post(`${LOCAL}/api/auth/test-sign-in`, { email: 'nobody@x.example' })).status).toBe(401);
  });

  it('signs an admin in with the second step done and a TEST MODE flag', async () => {
    const { post, call, directory } = setup({ env: on });
    directory.admins.push(owner);
    expect(await (await call(`${LOCAL}/api/health`)).json()).toMatchObject({ testMode: true });

    const res = await post(`${LOCAL}/api/auth/test-sign-in`, { email: owner.email });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ role: 'admin' });
    const cookie = testCookieFrom(res);
    expect(setCookies(res).find((x) => x.startsWith('trts_test='))).toMatch(/HttpOnly.*SameSite=Strict/);

    const me = await call(`${LOCAL}/api/me`, { headers: { Cookie: cookie } });
    expect(await me.json()).toEqual({
      role: 'admin',
      email: owner.email,
      needsSecondStep: false,
      staffRole: 'owner',
      testMode: true,
    });
    expect((await call(`${LOCAL}/api/admin/ping`, { headers: { Cookie: cookie } })).status).toBe(200);
  });

  it('signs a client in, and clients still cannot reach admin routes', async () => {
    const { post, call, directory } = setup({ env: on });
    directory.people.push(alice);
    const res = await post(`${LOCAL}/api/auth/test-sign-in`, { email: alice.email });
    expect(await res.json()).toEqual({ role: 'client' });
    const cookie = testCookieFrom(res);
    expect(await (await call(`${LOCAL}/api/me`, { headers: { Cookie: cookie } })).json()).toMatchObject({
      role: 'client',
      email: alice.email,
      testMode: true,
    });
    expect((await call(`${LOCAL}/api/admin/ping`, { headers: { Cookie: cookie } })).status).toBe(403);
  });

  it('ignores a test cookie anywhere test mode is off', async () => {
    const { post, directory } = setup({ env: on });
    directory.admins.push(owner);
    const cookie = testCookieFrom(await post(`${LOCAL}/api/auth/test-sign-in`, { email: owner.email }));
    const uat = setup({ env: { ENVIRONMENT: 'uat', TEST_MODE: 'on' } });
    uat.directory.admins.push(owner);
    expect((await uat.call(`${PORTAL}/api/me`, { headers: { Cookie: cookie } })).status).toBe(401);
    const off = setup({ env: { ENVIRONMENT: 'local' } });
    off.directory.admins.push(owner);
    expect((await off.call(`${LOCAL}/api/me`, { headers: { Cookie: cookie } })).status).toBe(401);
  });

  it('refuses a cookie signed with another key', async () => {
    const { post, directory } = setup({ env: on });
    directory.admins.push(owner);
    const cookie = testCookieFrom(await post(`${LOCAL}/api/auth/test-sign-in`, { email: owner.email }));
    const other = setup({ env: { ...on, SUPABASE_SERVICE_KEY: 'another-key' } });
    other.directory.admins.push(owner);
    expect((await other.call(`${LOCAL}/api/me`, { headers: { Cookie: cookie } })).status).toBe(401);
  });

  it('locks out a removed person on the next request, and expires after 8 hours', async () => {
    const { post, call, directory, advance } = setup({ env: on });
    directory.people.push(alice);
    const cookie = testCookieFrom(await post(`${LOCAL}/api/auth/test-sign-in`, { email: alice.email }));
    directory.inactive.add(alice.id);
    expect((await call(`${LOCAL}/api/me`, { headers: { Cookie: cookie } })).status).toBe(403);
    directory.inactive.delete(alice.id);
    advance(8 * 60 * 60 * 1000 + 1000);
    expect((await call(`${LOCAL}/api/me`, { headers: { Cookie: cookie } })).status).toBe(401);
  });

  it('sign-out clears the test cookie', async () => {
    const { post, directory } = setup({ env: on });
    directory.admins.push(owner);
    await post(`${LOCAL}/api/auth/test-sign-in`, { email: owner.email });
    expect(setCookies(await post(`${LOCAL}/api/auth/sign-out`, {})).join(' ')).toContain('trts_test=;');
  });
});
