import { beforeEach, describe, expect, it } from 'vitest';
import { setup } from './helpers';
import { freshDatabase, PgDb } from './pgDb';
import { eventsInRange, normalizeFeedUrl } from '../src/lib/calendar';
import type { PGlite } from '@electric-sql/pglite';

const OWNER = 'owner@trts.example';
const ASSISTANT = 'assistant@trts.example';
const OWNER_ID = '00000000-0000-4000-8000-000000000001';
const ASSISTANT_ID = '00000000-0000-4000-8000-000000000002';
const asStaff = (email: string, aal = 'aal2') => ({ Cookie: `trts_session=tok:user-${email}:${aal}` });
const json = { 'Content-Type': 'application/json' };
const FEED = 'https://calendar.example/private/timon.ics';
const FROM = new Date('2026-12-01T00:00:00Z');
const TO = new Date('2026-12-31T00:00:00Z');

const ICS = `BEGIN:VCALENDAR
VERSION:2.0
PRODID:-//test//EN
X-WR-CALNAME:Timon Calendar
BEGIN:VEVENT
UID:single-1
DTSTART:20261205T150000Z
DTEND:20261205T160000Z
SUMMARY:Dentist
END:VEVENT
BEGIN:VEVENT
UID:weekly-1
DTSTART:20261201T090000Z
DTEND:20261201T093000Z
RRULE:FREQ=WEEKLY;BYDAY=TU
SUMMARY:Standup
END:VEVENT
BEGIN:VEVENT
UID:weekly-1
RECURRENCE-ID:20261208T090000Z
DTSTART:20261208T100000Z
DTEND:20261208T103000Z
SUMMARY:Standup moved
END:VEVENT
BEGIN:VEVENT
UID:weekly-1
RECURRENCE-ID:20261215T090000Z
DTSTART:20261215T090000Z
DTEND:20261215T093000Z
STATUS:CANCELLED
SUMMARY:Standup
END:VEVENT
BEGIN:VEVENT
UID:allday-1
DTSTART;VALUE=DATE:20261225
DTEND;VALUE=DATE:20261226
SUMMARY:Holiday
END:VEVENT
END:VCALENDAR`;

describe('calendar feeds (pure)', () => {
  it('accepts webcal and https, refuses anything else', () => {
    expect(normalizeFeedUrl('webcal://calendar.example/a.ics')).toBe('https://calendar.example/a.ics');
    expect(normalizeFeedUrl(FEED)).toBe(FEED);
    expect(() => normalizeFeedUrl('http://calendar.example/a.ics')).toThrow();
    expect(() => normalizeFeedUrl('https://user:pw@calendar.example/a.ics')).toThrow();
    expect(() => normalizeFeedUrl('not a url')).toThrow();
  });

  it('expands recurring events, applies moved and cancelled occurrences, keeps all-day events', () => {
    const titles = eventsInRange(ICS, FROM, TO).map((e) => `${e.startsAt} ${e.title}`);
    expect(titles).toContain('2026-12-05T15:00:00.000Z Dentist');
    expect(titles).toContain('2026-12-01T09:00:00.000Z Standup');
    expect(titles).toContain('2026-12-08T10:00:00.000Z Standup moved');
    expect(titles.some((t) => t.startsWith('2026-12-15'))).toBe(false);
    expect(titles.some((t) => t.includes('Holiday'))).toBe(true);
    const holiday = eventsInRange(ICS, FROM, TO).find((e) => e.title === 'Holiday');
    expect(holiday?.allDay).toBe(true);
  });
});

let pg: PGlite;
let ctx: ReturnType<typeof setup>;
let feeds: Map<string, string>;

beforeEach(async () => {
  pg = await freshDatabase();
  await pg.query(`insert into portal.admins (id, email, role) values ($1, $2, 'owner'), ($3, $4, 'assistant')`, [
    OWNER_ID, OWNER, ASSISTANT_ID, ASSISTANT,
  ]);
  ctx = setup({ db: new PgDb(pg) });
  ctx.directory.admins.push(
    { id: OWNER_ID, authUserId: `user-${OWNER}`, email: OWNER, role: 'owner' },
    { id: ASSISTANT_ID, authUserId: `user-${ASSISTANT}`, email: ASSISTANT, role: 'assistant' },
  );
  ctx.auth.verifiedFactors.set(`user-${OWNER}`, 'f1');
  ctx.auth.verifiedFactors.set(`user-${ASSISTANT}`, 'f2');
  feeds = new Map([[FEED, ICS]]);
  ctx.deps.feedFetch = (async (input: RequestInfo | URL) => {
    const text = feeds.get(String(input));
    return text ? new Response(text, { status: 200 }) : new Response('nope', { status: 404 });
  }) as typeof fetch;
});

const get = (path: string, who = OWNER, aal = 'aal2') => ctx.call(path, { headers: asStaff(who, aal) });

describe('hub calendar routes', () => {
  it('the owner links a calendar: the name comes from the feed and the link is never sent back', async () => {
    const res = await ctx.call('/api/admin/calendar/links', {
      method: 'POST', headers: { ...asStaff(OWNER), ...json }, body: JSON.stringify({ url: `webcal://calendar.example/private/timon.ics` }),
    });
    expect(res.status).toBe(201);
    const created = (await res.json()) as any;
    expect(created).toMatchObject({ name: 'Timon Calendar', shown: true });

    const list = await get('/api/admin/calendar/links');
    const text = await list.text();
    expect(text).toContain('Timon Calendar');
    expect(text).not.toContain('calendar.example');
  });

  it('refuses a link that is not a feed, and a duplicate', async () => {
    const bad = await ctx.call('/api/admin/calendar/links', {
      method: 'POST', headers: { ...asStaff(OWNER), ...json }, body: JSON.stringify({ url: 'https://calendar.example/missing.ics' }),
    });
    expect(bad.status).toBe(400);
    expect(await bad.json()).toEqual({ error: 'feed_unreachable' });

    const add = () => ctx.call('/api/admin/calendar/links', {
      method: 'POST', headers: { ...asStaff(OWNER), ...json }, body: JSON.stringify({ url: FEED }),
    });
    expect((await add()).status).toBe(201);
    expect((await add()).status).toBe(409);
  });

  it('each person sees only their own calendars and events; bookings show to both', async () => {
    await ctx.call('/api/admin/calendar/links', {
      method: 'POST', headers: { ...asStaff(OWNER), ...json }, body: JSON.stringify({ url: FEED }),
    });
    await pg.query(
      `insert into portal.organizations (id, name) values ('00000000-0000-4000-8000-0000000000aa', 'Camp')`,
    );
    await pg.query(
      `insert into portal.crm_bookings (uid, organization_id, title, starts_at, ends_at)
       values ('bk-1', '00000000-0000-4000-8000-0000000000aa', 'Discovery call', '2026-12-10T14:00:00Z', '2026-12-10T14:30:00Z')`,
    );

    const owner = (await (await get(`/api/admin/calendar?from=${FROM.toISOString()}&to=${TO.toISOString()}`)).json()) as any;
    expect(owner.calendars).toHaveLength(1);
    expect(owner.events.some((e: any) => e.title === 'Dentist' && e.source === 'calendar')).toBe(true);
    expect(owner.events.some((e: any) => e.title === 'Discovery call' && e.source === 'booking')).toBe(true);

    const assistant = (await (await get(`/api/admin/calendar?from=${FROM.toISOString()}&to=${TO.toISOString()}`, ASSISTANT)).json()) as any;
    expect(assistant.calendars).toHaveLength(0);
    expect(assistant.events.map((e: any) => e.title)).toEqual(['Discovery call']);
  });

  it('ticking a calendar off hides its events; an unreadable feed is named, not shown', async () => {
    const add = (await (await ctx.call('/api/admin/calendar/links', {
      method: 'POST', headers: { ...asStaff(OWNER), ...json }, body: JSON.stringify({ url: FEED }),
    })).json()) as any;
    const range = `from=${FROM.toISOString()}&to=${TO.toISOString()}`;

    await ctx.call(`/api/admin/calendar/links/${add.id}`, {
      method: 'PATCH', headers: { ...asStaff(OWNER), ...json }, body: JSON.stringify({ shown: false }),
    });
    const off = (await (await get(`/api/admin/calendar?${range}`)).json()) as any;
    expect(off.events).toHaveLength(0);

    await ctx.call(`/api/admin/calendar/links/${add.id}`, {
      method: 'PATCH', headers: { ...asStaff(OWNER), ...json }, body: JSON.stringify({ shown: true }),
    });
    feeds.delete(FEED);
    const broken = (await (await get(`/api/admin/calendar?${range}`)).json()) as any;
    expect(broken.unreadable).toEqual(['Timon Calendar']);
    expect(JSON.stringify(broken)).not.toContain('calendar.example');
  });

  it('removing a link and asking without the authenticator step are both refused', async () => {
    const add = (await (await ctx.call('/api/admin/calendar/links', {
      method: 'POST', headers: { ...asStaff(OWNER), ...json }, body: JSON.stringify({ url: FEED }),
    })).json()) as any;
    const noSecondStep = await get('/api/admin/calendar?from=2026-12-01T00:00:00Z&to=2026-12-02T00:00:00Z', OWNER, 'aal1');
    expect(noSecondStep.status).toBe(403);

    const del = await ctx.call(`/api/admin/calendar/links/${add.id}`, { method: 'DELETE', headers: { ...asStaff(OWNER), ...json } });
    expect(del.status).toBe(200);
    expect(((await (await get('/api/admin/calendar/links')).json()) as any).links).toHaveLength(0);
  });
});
