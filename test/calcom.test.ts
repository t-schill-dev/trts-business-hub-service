import { beforeEach, describe, expect, it } from 'vitest';
import { setup } from './helpers';
import { freshDatabase, PgDb } from './pgDb';
import type { PGlite } from '@electric-sql/pglite';

const SECRET = 'test-calcom-secret-123';
const OWNER = 'owner@trts.example';
const OWNER_ID = '00000000-0000-4000-8000-000000000001';
const asOwner = { Cookie: `trts_session=tok:user-${OWNER}:aal2` };

let pg: PGlite;
let ctx: ReturnType<typeof setup>;

beforeEach(async () => {
  pg = await freshDatabase();
  await pg.query(`insert into portal.admins (id, email, role) values ($1, $2, 'owner')`, [OWNER_ID, OWNER]);
  ctx = setup({ db: new PgDb(pg), env: { CALCOM_WEBHOOK_SECRET: SECRET } });
  ctx.directory.admins.push({ id: OWNER_ID, authUserId: `user-${OWNER}`, email: OWNER, role: 'owner' });
  ctx.auth.verifiedFactors.set(`user-${OWNER}`, 'f1');
});

async function sign(body: string, secret = SECRET) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(body));
  return [...new Uint8Array(sig)].map((x) => x.toString(16).padStart(2, '0')).join('');
}
const event = (trigger: string, over: Record<string, unknown> = {}, email = 'Jordan@Camp.example') =>
  JSON.stringify({
    triggerEvent: trigger,
    payload: {
      uid: 'bk1',
      title: 'Discovery call between Saige and Jordan',
      startTime: '2026-11-25T19:00:00Z',
      endTime: '2026-11-25T19:30:00Z',
      attendees: [{ name: 'Jordan P.', email }],
      responses: { notes: { value: 'We need a trauma-informed onboarding course.' }, source: { value: 'linkedin' } },
      ...over,
    },
  });
const send = async (body: string, signature?: string) =>
  ctx.call('/api/webhooks/calcom', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-cal-signature-256': signature ?? (await sign(body)) },
    body,
  });
const record = async (orgId: string) =>
  (await (await ctx.call(`/api/admin/crm/contacts/${orgId}`, { headers: asOwner })).json()) as any;

describe('Cal.com webhook', () => {
  it('refuses a wrong or missing signature and stores nothing', async () => {
    const body = event('BOOKING_CREATED');
    expect((await send(body, 'nope')).status).toBe(401);
    const none = await ctx.call('/api/webhooks/calcom', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
    expect(none.status).toBe(401);
    expect((await send(body, await sign(body, 'other-secret'))).status).toBe(401);
    expect(((await pg.query(`select count(*)::int as n from portal.organizations`)).rows[0] as any).n).toBe(0);
  });

  it('answers 503 when the secret is not configured', async () => {
    const off = setup({ db: new PgDb(pg), env: { CALCOM_WEBHOOK_SECRET: undefined } });
    const res = await off.call('/api/webhooks/calcom', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: event('BOOKING_CREATED') });
    expect(res.status).toBe(503);
  });

  it('a new booker becomes a lead with the booking on the timeline and the deal at Meeting scheduled', async () => {
    const res = await send(event('BOOKING_CREATED'));
    expect(res.status).toBe(200);
    const org = (await pg.query(`select id, lifecycle, source from portal.organizations`)).rows[0] as any;
    expect(org).toMatchObject({ lifecycle: 'lead', source: 'Cal.com (linkedin)' });
    const rec = await record(org.id);
    expect(rec.contacts[0]).toMatchObject({ email: 'jordan@camp.example', isMain: true });
    expect(rec.deals[0].stage).toBe('meeting_scheduled');
    expect(rec.timeline.map((t: any) => t.kind).sort()).toEqual(['booking', 'lead_created']);
    const booking = rec.timeline.find((t: any) => t.kind === 'booking');
    expect(booking.title).toMatch(/^Call booked: /);
    expect(booking.body).toContain('trauma-informed');
  });

  it('a known contact keeps its record and a redelivered event is stored once', async () => {
    await send(event('BOOKING_CREATED'));
    const again = (await (await send(event('BOOKING_CREATED'))).json()) as any;
    expect(again.stored).toBe(false);
    const other = await send(event('BOOKING_CREATED', { uid: 'bk2', startTime: '2026-12-02T19:00:00Z' }));
    expect(other.status).toBe(200);
    expect(((await pg.query(`select count(*)::int as n from portal.organizations`)).rows[0] as any).n).toBe(1);
    expect(((await pg.query(`select count(*)::int as n from portal.crm_bookings`)).rows[0] as any).n).toBe(2);
  });

  it('a reschedule replaces the old booking; a cancellation marks it cancelled', async () => {
    await send(event('BOOKING_CREATED'));
    await send(event('BOOKING_RESCHEDULED', { uid: 'bk3', rescheduleUid: 'bk1', startTime: '2026-11-26T19:00:00Z' }));
    let rows = (await pg.query(`select uid, status from portal.crm_bookings order by uid`)).rows;
    expect(rows).toEqual([{ uid: 'bk1', status: 'cancelled' }, { uid: 'bk3', status: 'booked' }]);
    await send(event('BOOKING_CANCELLED', { uid: 'bk3', startTime: '2026-11-26T19:00:00Z' }));
    rows = (await pg.query(`select uid, status from portal.crm_bookings order by uid`)).rows;
    expect(rows[1]).toEqual({ uid: 'bk3', status: 'cancelled' });
  });

  it('a booker is inbound; a cancelled call moves Call booked back to Contacted unless another call is booked', async () => {
    await send(event('BOOKING_CREATED', { startTime: '2030-01-08T19:00:00Z' }));
    await send(event('BOOKING_CREATED', { uid: 'bk2', startTime: '2030-01-15T19:00:00Z' }));
    const org = (await pg.query(`select id, origin from portal.organizations`)).rows[0] as any;
    expect(org.origin).toBe('inbound');
    await send(event('BOOKING_CANCELLED', { startTime: '2030-01-08T19:00:00Z' }));
    expect((await record(org.id)).deals[0].stage).toBe('meeting_scheduled');
    await send(event('BOOKING_CANCELLED', { uid: 'bk2', startTime: '2030-01-15T19:00:00Z' }));
    const rec = await record(org.id);
    expect(rec.deals[0].stage).toBe('contacted');
    expect(rec.timeline.some((t: any) => t.title === 'Stage: Call booked to Contacted (call cancelled)')).toBe(true);
  });

  it('turns a tracked link slug into the link name and ignores other events', async () => {
    await pg.query(`insert into portal.crm_links (slug, label) values ('linkedin', 'LinkedIn post')`);
    await send(event('BOOKING_CREATED'));
    expect(((await pg.query(`select source from portal.organizations`)).rows[0] as any).source).toBe('LinkedIn post');
    const ping = await send(JSON.stringify({ triggerEvent: 'PING', createdAt: '2026-11-25T00:00:00Z' }));
    expect(((await ping.json()) as any).stored).toBe(false);
  });

  it("answers Cal.com's own test ping (a payload with no booking id) with 200", async () => {
    const body = JSON.stringify({
      triggerEvent: 'PING',
      createdAt: '2026-11-25T00:00:00Z',
      payload: { type: 'Test', title: 'Test trigger event', startTime: '2026-11-25T00:00:00Z', attendees: [{ email: 'a@b.example', name: 'Test' }] },
    });
    const r = await send(body);
    expect(r.status).toBe(200);
    expect(((await r.json()) as any).stored).toBe(false);
    expect((await pg.query(`select count(*)::int as n from portal.organizations`)).rows[0]).toMatchObject({ n: 0 });
  });

  it('Today lists the booked call', async () => {
    const soon = '2026-11-12T16:00:00Z'; // an hour after the test clock (2026-11-12 15:00)
    await send(event('BOOKING_CREATED', { startTime: soon }));
    const t = (await (await ctx.call('/api/admin/crm/today', { headers: asOwner })).json()) as any;
    expect(t.calls).toHaveLength(1);
    expect(t.calls[0]).toMatchObject({ organizationName: 'Jordan P.' });
  });
});
