import { describe, expect, it, vi } from 'vitest';
import { alice, setup } from './helpers';

/** A code request for Alice, with the setup's environment and an optional token. */
function build(env: Record<string, string | undefined>, verdict: boolean | 'throws' = true) {
  const ctx = setup({ env: env as never });
  ctx.directory.people.push({ ...alice });
  const verify = vi.fn(async () => {
    if (verdict === 'throws') throw new Error('siteverify down');
    return verdict;
  });
  ctx.deps.verifyCaptcha = verify;
  const ask = (token?: string) => ctx.post('/api/auth/request-code', token === undefined ? { email: alice.email } : { email: alice.email, turnstileToken: token });
  return { ...ctx, verify, ask };
}

describe('sign-in bot check (Turnstile)', () => {
  it('uat: a passing token sends the code, and the verifier gets the secret and the token', async () => {
    const t = build({ ENVIRONMENT: 'uat', TURNSTILE_SIGNIN_SECRET: 'sec' });
    const res = await t.ask('good-token');
    expect(res.status).toBe(202);
    expect(t.auth.sent).toEqual([alice.email]);
    expect(t.verify).toHaveBeenCalledWith('good-token', null, 'sec');
  });

  it('uat and prod: no token, a failing token, or a verifier that cannot run means no code', async () => {
    for (const environment of ['uat', 'prod']) {
      const none = build({ ENVIRONMENT: environment, TURNSTILE_SIGNIN_SECRET: 'sec' });
      expect((await none.ask()).status).toBe(403);
      expect(none.verify).not.toHaveBeenCalled();

      const bad = build({ ENVIRONMENT: environment, TURNSTILE_SIGNIN_SECRET: 'sec' }, false);
      const res = await bad.ask('bad-token');
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: 'captcha_failed' });

      const down = build({ ENVIRONMENT: environment, TURNSTILE_SIGNIN_SECRET: 'sec' }, 'throws');
      expect((await down.ask('t')).status).toBe(403);

      expect(none.auth.sent.length + bad.auth.sent.length + down.auth.sent.length).toBe(0);
    }
  });

  it('uat and prod: a missing secret refuses (fail closed), never lets everyone in', async () => {
    const t = build({ ENVIRONMENT: 'uat', TURNSTILE_SIGNIN_SECRET: undefined });
    expect((await t.ask('any')).status).toBe(403);
    expect(t.auth.sent).toEqual([]);
  });

  it('dev (previews): no secret means no check; with a secret it is checked', async () => {
    const open = build({ ENVIRONMENT: 'dev', TURNSTILE_SIGNIN_SECRET: undefined });
    expect((await open.ask()).status).toBe(202);
    const checked = build({ ENVIRONMENT: 'dev', TURNSTILE_SIGNIN_SECRET: 'sec' });
    expect((await checked.ask()).status).toBe(403);
  });

  it('local: no check at all', async () => {
    const t = build({ ENVIRONMENT: 'local' });
    expect((await t.ask()).status).toBe(202);
    expect(t.verify).not.toHaveBeenCalled();
  });

  it('a refused check answers the same for an unknown email (nothing about the account shows)', async () => {
    const t = build({ ENVIRONMENT: 'uat', TURNSTILE_SIGNIN_SECRET: 'sec' }, false);
    const known = await t.ask('x');
    const unknown = await t.post('/api/auth/request-code', { email: 'nobody@example.test', turnstileToken: 'x' });
    expect([known.status, await known.json()]).toEqual([unknown.status, await unknown.json()]);
  });

  it('the site key is public on /api/health, and the secret never is', async () => {
    const t = build({ ENVIRONMENT: 'uat', TURNSTILE_SIGNIN_SECRET: 'sec', TURNSTILE_SIGNIN_SITE_KEY: '0xSITEKEY' });
    const body = JSON.stringify(await (await t.call('/api/health')).json());
    expect(body).toContain('0xSITEKEY');
    expect(body).not.toContain('sec"');
    const off = build({ TURNSTILE_SIGNIN_SITE_KEY: '' });
    expect(((await (await off.call('/api/health')).json()) as { turnstileSiteKey: unknown }).turnstileSiteKey).toBeNull();
  });
});
