import { Hono } from 'hono';
import type { AppEnv } from '../app';
import { requireAal2, requireAdmin } from '../middleware';
import { body, handle, pathId, send, type Ctx } from '../lib/http';
import { InvalidInput } from '../lib/validate';
import * as api from '../contract';
import { eventsInRange, fetchFeed, FeedError, normalizeFeedUrl, parseCalendarName } from '../lib/calendar';

// Hub calendar (plan step 1b). Every route: signed-in staff AND the
// authenticator step (aal2). Each person links and sees only their own
// calendars; Cal.com bookings are shown to all staff, as Today already does.
// Feed links are read here and never sent back to the browser.

export const calendarRoutes = new Hono<AppEnv>();
calendarRoutes.use('*', requireAdmin, requireAal2);

const adminId = (c: Ctx) => c.get('admin')!.id;
const DAY = 24 * 60 * 60 * 1000;
const MAX_RANGE_DAYS = 62;

interface FeedLink {
  id: string;
  name: string;
  shown: boolean;
  feedUrl: string;
}

calendarRoutes.get(
  '/',
  handle(async (c) => {
    const now = c.get('deps').now().getTime();
    const from = new Date(c.req.query('from') ?? now - 7 * DAY);
    const to = new Date(c.req.query('to') ?? now + 60 * DAY);
    if (Number.isNaN(from.getTime())) throw new InvalidInput('from');
    if (Number.isNaN(to.getTime()) || to <= from) throw new InvalidInput('to');
    if (to.getTime() - from.getTime() > MAX_RANGE_DAYS * DAY) throw new InvalidInput('to');

    const { db, feedFetch } = c.get('deps');
    const { links } = await db.rpc<{ links: FeedLink[] }>('calendar_feed_links', { adminId: adminId(c) });

    const unreadable: string[] = [];
    const readers = links
      .filter((l) => l.shown)
      .map(async (l) => {
        try {
          const ics = await fetchFeed(l.feedUrl, feedFetch);
          return eventsInRange(ics, from, to).map((e) => ({
            ...e,
            source: 'calendar' as const,
            calendarId: l.id,
            calendarName: l.name,
          }));
        } catch {
          unreadable.push(l.name);
          return [];
        }
      });
    const calendarEvents = (await Promise.all(readers)).flat();

    const { bookings } = await db.rpc<{
      bookings: { id: string; title: string; startsAt: string; endsAt: string | null }[];
    }>('calendar_bookings', { from: from.toISOString(), to: to.toISOString() });
    const bookingEvents = bookings.map((b) => ({
      id: `booking|${b.id}`,
      title: b.title,
      startsAt: b.startsAt,
      endsAt: b.endsAt,
      allDay: false,
      source: 'booking' as const,
      calendarId: null,
      calendarName: null,
    }));

    const events = [...calendarEvents, ...bookingEvents].sort((a, b) => a.startsAt.localeCompare(b.startsAt));
    return send(c, api.calendarEventsResponse, {
      calendars: links.map(({ id, name, shown }) => ({ id, name, shown })),
      events,
      unreadable,
    });
  }),
);

calendarRoutes.get(
  '/links',
  handle(async (c) => {
    const r = await c.get('deps').db.rpc('calendar_link_list', { adminId: adminId(c) });
    return send(c, api.calendarLinksResponse, r);
  }),
);

/** Checks the pasted link by reading it once, then stores it with the calendar's own name. */
calendarRoutes.post(
  '/links',
  handle(async (c) => {
    const b = await body(c, api.addCalendarLinkRequest);
    const { db, feedFetch } = c.get('deps');
    try {
      const url = normalizeFeedUrl(b.url);
      const ics = await fetchFeed(url, feedFetch);
      const name = parseCalendarName(ics);
      const created = await db.rpc('calendar_link_add', { adminId: adminId(c), feedUrl: url, name });
      return send(c, api.calendarLink, created, 201);
    } catch (err) {
      if (err instanceof FeedError) return c.json({ error: err.reason }, 400);
      throw err;
    }
  }),
);

calendarRoutes.patch(
  '/links/:id',
  handle(async (c) => {
    const b = await body(c, api.updateCalendarLinkRequest);
    const r = await c.get('deps').db.rpc('calendar_link_update', {
      adminId: adminId(c),
      id: pathId(c),
      shown: b.shown,
      name: b.name,
    });
    return send(c, api.calendarLink, r);
  }),
);

calendarRoutes.delete(
  '/links/:id',
  handle(async (c) => {
    await c.get('deps').db.rpc('calendar_link_remove', { adminId: adminId(c), id: pathId(c) });
    return send(c, api.okResponse, { ok: true });
  }),
);
