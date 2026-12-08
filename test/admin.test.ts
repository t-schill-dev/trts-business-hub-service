import { describe, expect, it } from 'vitest';
import { alice, setCookies, setup } from './helpers';

const owner = 'owner@trts.example';
const cookie = (email: string, aal = 'aal1') => ({ Cookie: `trts_session=tok:user-${email}:${aal}` });

function withAdmin() {
  const ctx = setup();
  ctx.directory.admins.push({ id: 'a1', authUserId: `user-${owner}`, email: owner });
  return ctx;
}

describe('admin authenticator step', () => {
  it('keeps clients out of every admin route', async () => {
    const { call, post, directory } = setup();
    directory.people.push({ ...alice, authUserId: `user-${alice.email}` });
    const h = cookie(alice.email);
    expect((await call('/api/admin/mfa', { headers: h })).status).toBe(403);
    expect((await post('/api/admin/mfa/enroll', {}, h)).status).toBe(403);
    expect((await post('/api/admin/mfa/verify', { code: '123456' }, h)).status).toBe(403);
    expect((await call('/api/admin/ping', { headers: h })).status).toBe(403);
  });

  it('requires a session', async () => {
    const { call } = withAdmin();
    expect((await call('/api/admin/mfa')).status).toBe(401);
  });

  it('reports that setup is still needed', async () => {
    const { call } = withAdmin();
    const res = await call('/api/admin/mfa', { headers: cookie(owner) });
    expect(await res.json()).toEqual({ enrolled: false, secondStepDone: false, fresh: false });
  });

  it('enrolls, then confirms with a correct code and upgrades the session', async () => {
    const { call, post, auth } = withAdmin();
    const enroll = await post('/api/admin/mfa/enroll', {}, cookie(owner));
    expect(enroll.status).toBe(200);
    expect(await enroll.json()).toMatchObject({ factorId: 'factor-1', secret: 'SECRET' });

    const verify = await post('/api/admin/mfa/verify', { code: '123456', factorId: 'factor-1' }, cookie(owner));
    expect(verify.status).toBe(200);
    expect(decodeURIComponent(setCookies(verify).join(' '))).toContain(`tok:user-${owner}:aal2`);
    expect(auth.verifiedFactors.get(`user-${owner}`)).toBe('factor-1');

    const status = await call('/api/admin/mfa', { headers: cookie(owner, 'aal2') });
    expect(await status.json()).toEqual({ enrolled: true, secondStepDone: true, fresh: true });
  });

  it('refuses a wrong code and a malformed code', async () => {
    const { post } = withAdmin();
    const wrong = await post('/api/admin/mfa/verify', { code: '000000', factorId: 'factor-1' }, cookie(owner));
    expect(wrong.status).toBe(401);
    expect(decodeURIComponent(setCookies(wrong).join(' '))).not.toContain('aal2');
    const bad = await post('/api/admin/mfa/verify', { code: 'abc', factorId: 'factor-1' }, cookie(owner));
    expect(bad.status).toBe(400);
  });

  it('refuses a second enrollment once confirmed, so a stolen aal1 session cannot swap the device', async () => {
    const { post, auth } = withAdmin();
    auth.verifiedFactors.set(`user-${owner}`, 'factor-1');
    const res = await post('/api/admin/mfa/enroll', {}, cookie(owner));
    expect(res.status).toBe(409);
    expect(auth.enrolled).toEqual([]);
  });

  it('uses the confirmed factor and ignores a factor id sent by the browser', async () => {
    const { post, auth } = withAdmin();
    auth.verifiedFactors.set(`user-${owner}`, 'factor-real');
    const res = await post('/api/admin/mfa/verify', { code: '123456', factorId: 'factor-other' }, cookie(owner));
    expect(res.status).toBe(200);
    expect(auth.verifiedFactors.get(`user-${owner}`)).toBe('factor-real');
  });

  it('opens admin data only at aal2', async () => {
    const { call } = withAdmin();
    const first = await call('/api/admin/ping', { headers: cookie(owner, 'aal1') });
    expect(first.status).toBe(403);
    expect(await first.json()).toEqual({ error: 'second_step_required' });
    const second = await call('/api/admin/ping', { headers: cookie(owner, 'aal2') });
    expect(second.status).toBe(200);
  });
});

describe('Security tab: add, switch and remove authenticators', () => {
  const aal2 = () => cookie(owner, 'aal2');

  it('needs the full gate for every change', async () => {
    const { call, post, send } = withAdmin();
    expect((await call('/api/admin/security/authenticators', { headers: cookie(owner) })).status).toBe(403);
    expect((await post('/api/admin/security/authenticators', { name: 'x' }, cookie(owner))).status).toBe(403);
    expect((await post('/api/admin/security/authenticators/confirm', { factorId: 'f', code: '123456' }, cookie(owner))).status).toBe(403);
    expect((await send('DELETE', '/api/admin/security/authenticators/f', {}, cookie(owner))).status).toBe(403);
  });

  it('lists, adds with a name and confirms with a correct code', async () => {
    const { call, post, auth } = withAdmin();
    auth.verifiedFactors.set(`user-${owner}`, 'factor-old');
    const add = await post('/api/admin/security/authenticators', { name: 'Passwords app' }, aal2());
    expect(add.status).toBe(200);
    expect(await add.json()).toMatchObject({ secret: 'SECRET' });
    expect(auth.enrolledNames).toEqual(['Passwords app']);
    expect((await post('/api/admin/security/authenticators/confirm', { factorId: 'factor-new', code: '000000' }, aal2())).status).toBe(401);
    expect((await post('/api/admin/security/authenticators/confirm', { factorId: 'factor-new', code: '123456' }, aal2())).status).toBe(200);
    const list = (await (await call('/api/admin/security/authenticators', { headers: aal2() })).json()) as { authenticators: { id: string }[] };
    expect(list.authenticators.map((a) => a.id)).toEqual(['factor-old', 'factor-new']);
  });

  it('refuses a name already in use and an empty name', async () => {
    const { post } = withAdmin();
    expect((await post('/api/admin/security/authenticators', { name: 'taken' }, aal2())).status).toBe(409);
    expect((await post('/api/admin/security/authenticators', { name: '  ' }, aal2())).status).toBe(400);
  });

  it('removes one authenticator but never the last', async () => {
    const { send, auth } = withAdmin();
    const user = `user-${owner}`;
    auth.verifiedFactors.set(user, 'factor-old');
    auth.extraFactors.set(user, [{ id: 'factor-new', name: 'Passwords app' }]);
    const del = (id: string) => send('DELETE', `/api/admin/security/authenticators/${id}`, {}, aal2());
    expect((await del('nope')).status).toBe(404);
    expect((await del('factor-old')).status).toBe(200);
    expect(auth.removed).toEqual(['factor-old']);
    const last = await del('factor-new');
    expect(last.status).toBe(409);
    expect(await last.json()).toEqual({ error: 'last_authenticator' });
    expect(auth.removed).toEqual(['factor-old']);
  });
});

describe('once-a-day authenticator (trusted device)', () => {
  const deviceCookie = (res: Response) => {
    const line = setCookies(res).find((l) => l.startsWith('trts_device='));
    return line ? line.split(';')[0]! : '';
  };

  async function verified() {
    const ctx = withAdmin();
    ctx.auth.verifiedFactors.set(`user-${owner}`, 'factor-1');
    const verify = await ctx.post('/api/admin/mfa/verify', { code: '123456' }, cookie(owner));
    return { ctx, device: deviceCookie(verify), verify };
  }

  it('a correct authenticator code remembers this browser for 24 hours (HttpOnly, Strict)', async () => {
    const { verify, device } = await verified();
    expect(device).toMatch(/^trts_device=.+\..+$/);
    const line = setCookies(verify).find((l) => l.startsWith('trts_device='))!;
    expect(line).toMatch(/HttpOnly/i);
    expect(line).toMatch(/SameSite=Strict/i);
    expect(line).toMatch(/Max-Age=86400/);
  });

  it('after the idle sign-out, the emailed code alone opens admin data on that browser, but not on another', async () => {
    const { ctx, device } = await verified();
    const trusted = { Cookie: `trts_session=tok:user-${owner}:aal1; ${device}` };
    expect((await ctx.call('/api/admin/ping', { headers: trusted })).status).toBe(200);
    expect(await (await ctx.call('/api/admin/mfa', { headers: trusted })).json()).toEqual({ enrolled: true, secondStepDone: true, fresh: false });
    expect((await ctx.call('/api/admin/ping', { headers: cookie(owner, 'aal1') })).status).toBe(403); // no cookie
  });

  it('the page is told no second step is needed on a trusted browser, and is told so on another', async () => {
    const { ctx, device } = await verified();
    const trusted = { Cookie: `trts_session=tok:user-${owner}:aal1; ${device}` };
    expect(((await (await ctx.call('/api/me', { headers: trusted })).json()) as any).needsSecondStep).toBe(false);
    expect(((await (await ctx.call('/api/me', { headers: cookie(owner, 'aal1') })).json()) as any).needsSecondStep).toBe(true);
  });

  it('a forged, edited or other person\'s cookie does not count', async () => {
    const { ctx, device } = await verified();
    const [body, sig] = device.replace('trts_device=', '').split('.');
    for (const bad of [`trts_device=${body}.${sig!.slice(0, -2)}xx`, `trts_device=${body}x.${sig}`, 'trts_device=nonsense']) {
      expect((await ctx.call('/api/admin/ping', { headers: { Cookie: `trts_session=tok:user-${owner}:aal1; ${bad}` } })).status).toBe(403);
    }
    ctx.directory.admins.push({ id: 'a2', authUserId: 'user-other@trts.example', email: 'other@trts.example' });
    expect((await ctx.call('/api/admin/ping', { headers: { Cookie: `trts_session=tok:user-other@trts.example:aal1; ${device}` } })).status).toBe(403);
  });

  it('changing authenticators or recovery codes still needs a fresh code in this session', async () => {
    const { ctx, device } = await verified();
    const trusted = { Cookie: `trts_session=tok:user-${owner}:aal1; ${device}` };
    for (const path of ['/api/admin/security/authenticators', '/api/admin/security/recovery-codes']) {
      const res = await ctx.call(path, { headers: trusted });
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: 'second_step_required' });
    }
    const fresh = { Cookie: `trts_session=tok:user-${owner}:aal2; ${device}` };
    expect((await ctx.call('/api/admin/security/authenticators', { headers: fresh })).status).toBe(200);
  });

  it('signing out on purpose ends the trust on that browser', async () => {
    const { ctx, device } = await verified();
    const out = await ctx.post('/api/auth/sign-out', {}, { Cookie: `trts_session=tok:user-${owner}:aal1; ${device}` });
    const line = setCookies(out).find((l) => l.startsWith('trts_device='))!;
    expect(line).toMatch(/Max-Age=0|Expires=Thu, 01 Jan 1970/i);
  });

  it('a client cookie never makes a client an admin', async () => {
    const { ctx, device } = await verified();
    ctx.directory.people.push({ ...alice, authUserId: `user-${alice.email}` });
    expect((await ctx.call('/api/admin/ping', { headers: { Cookie: `trts_session=tok:user-${alice.email}:aal1; ${device}` } })).status).toBe(403);
  });
});
