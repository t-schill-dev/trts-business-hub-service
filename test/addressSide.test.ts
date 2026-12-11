import { describe, expect, it } from 'vitest';
import { setup } from './helpers';
import { noticeEmail, recoveryNoticeEmail, teamAlertEmail } from '../src/lib/mailer';

const HUB = 'https://hub.example.test';
const PORTAL = 'https://portal.example.test';

describe('each address serves only its own side', () => {
  const ctx = setup();

  it('hub: client endpoints are not found, staff endpoints answer as before', async () => {
    expect((await ctx.call(`${HUB}/api/me/overview`)).status).toBe(404);
    expect((await ctx.call(`${HUB}/api/me`)).status).toBe(401); // who am I answers on both addresses; signed out is 401, not 404
    expect((await ctx.call(`${HUB}/api/admin/clients`)).status).toBe(401); // reaches the session check
  });

  it('portal: staff endpoints are not found, client endpoints answer as before', async () => {
    expect((await ctx.call(`${PORTAL}/api/admin/clients`)).status).toBe(404);
    expect((await ctx.call(`${PORTAL}/api/admin/crm/contacts`)).status).toBe(404);
    expect((await ctx.call(`${PORTAL}/api/me/overview`)).status).toBe(401);
  });

  it('any other address (previews, local) serves both sides', async () => {
    expect((await ctx.call('https://trts-hub-web-uat.example.workers.dev/api/me/overview')).status).toBe(401);
    expect((await ctx.call('https://trts-hub-web-uat.example.workers.dev/api/admin/clients')).status).toBe(401);
    expect((await ctx.call('/api/admin/clients')).status).toBe(401);
  });

  it('health, sign-in and public intake stay open on both addresses', async () => {
    for (const base of [HUB, PORTAL]) {
      expect((await ctx.call(`${base}/api/health`)).status).toBe(200);
      expect((await ctx.call(`${base}/api/auth/session`)).status).not.toBe(404);
    }
  });

  it('a path that only starts like a side is not blocked (/api/meeting is not /api/me)', async () => {
    for (const path of ['/api/meeting', '/api/administrator']) {
      const hub = (await ctx.call(`${HUB}${path}`)).status;
      expect(hub).toBe((await ctx.call(`https://other.example.test${path}`)).status); // same answer as on any other address
    }
  });
});

describe('email links go to the right address', () => {
  const brand = { portalUrl: PORTAL, hubUrl: HUB, brandName: 'Brand', ownerName: 'O', ownerTitle: 'T', contactEmail: 'c@x.test' };
  const base = { to: 'a@x.test', title: 'T', link: '/files', organizationId: 'o1', kind: 'client_event' } as any;

  it('staff emails use the hub address', () => {
    expect(teamAlertEmail({ to: 'a@x.test', count: 1, mentioned: false } as any, brand).text).toContain(`${HUB}/admin/messages`);
    expect(noticeEmail({ ...base, kind: 'owner_event', link: '/admin/contacts/o1' }, brand).text).toContain(`${HUB}/admin/contacts/o1`);
    expect(recoveryNoticeEmail(brand).text).toContain(HUB);
  });

  it('client emails and reminders keep the portal address', () => {
    expect(noticeEmail(base, brand).text).toContain(`${PORTAL}/files`);
    expect(noticeEmail({ ...base, kind: 'reminder' }, brand).text).toContain(`${PORTAL}/files`);
  });

  it('without a hub address, staff emails fall back to the portal address', () => {
    const { hubUrl: _unused, ...old } = brand;
    expect(teamAlertEmail({ to: 'a@x.test', count: 1, mentioned: false } as any, old).text).toContain(`${PORTAL}/admin/messages`);
  });
});
