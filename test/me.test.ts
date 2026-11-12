import { describe, expect, it } from 'vitest';
import { alice, setCookies, setup } from './helpers';

const cookie = (email: string, aal = 'aal1') => ({ Cookie: `trts_session=tok:user-${email}:${aal}` });

describe('GET /api/me', () => {
  it('requires a session', async () => {
    const { call } = setup();
    const res = await call('/api/me');
    expect(res.status).toBe(401);
  });

  it('returns the client profile from the database record', async () => {
    const { call, directory } = setup();
    directory.people.push({ ...alice, authUserId: `user-${alice.email}` });
    directory.approvers.add(alice.id);
    const res = await call('/api/me', { headers: cookie(alice.email) });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      role: 'client',
      email: alice.email,
      displayName: 'Alice',
      isApprover: true,
    });
  });

  it('locks out a removed person on their very next request', async () => {
    const { call, directory } = setup();
    directory.people.push({ ...alice, authUserId: `user-${alice.email}` });
    expect((await call('/api/me', { headers: cookie(alice.email) })).status).toBe(200);

    directory.inactive.add(alice.id);
    const res = await call('/api/me', { headers: cookie(alice.email) });
    expect(res.status).toBe(403);
    expect(setCookies(res).join(' ')).toContain('trts_session=;');
  });

  it('shows admins the second step until they are at aal2', async () => {
    const { call, directory } = setup();
    directory.admins.push({ id: 'a1', authUserId: 'user-owner@trts.example', email: 'owner@trts.example' });
    const first = await call('/api/me', { headers: cookie('owner@trts.example', 'aal1') });
    expect(await first.json()).toMatchObject({ role: 'admin', needsSecondStep: true });
    const second = await call('/api/me', { headers: cookie('owner@trts.example', 'aal2') });
    expect(await second.json()).toMatchObject({ role: 'admin', needsSecondStep: false });
  });

  it('renews the sliding 30-minute cookie on use', async () => {
    const { call, directory } = setup();
    directory.people.push({ ...alice, authUserId: `user-${alice.email}` });
    const res = await call('/api/me', {
      headers: { Cookie: `trts_session=tok:user-${alice.email}:aal1; trts_refresh=refresh-x` },
    });
    expect(setCookies(res).some((c) => /Max-Age=1800/.test(c))).toBe(true);
  });

  it('ignores a forged or expired token', async () => {
    const { call } = setup();
    const res = await call('/api/me', { headers: { Cookie: 'trts_session=forged' } });
    expect(res.status).toBe(401);
  });
});
