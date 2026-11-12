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
    expect(await res.json()).toEqual({ enrolled: false, secondStepDone: false });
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
    expect(await status.json()).toEqual({ enrolled: true, secondStepDone: true });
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
