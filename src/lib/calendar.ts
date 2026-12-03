// Reads iCal feeds for the hub Calendar (plan step 1b). Read-only: the hub
// never writes to a feed. A feed link is a secret, so errors name the calendar
// only, never the link.

import ICAL from 'ical.js';

export const MAX_FEED_BYTES = 3_000_000;
const FEED_TIMEOUT_MS = 8_000;
const MAX_OCCURRENCES = 500;

export class FeedError extends Error {
  constructor(public readonly reason: 'feed_invalid' | 'feed_unreachable') {
    super(reason);
    this.name = 'FeedError';
  }
}

/** webcal:// and https:// only. Anything else is refused before any request. */
export function normalizeFeedUrl(raw: string): string {
  let url = raw.trim();
  if (/^webcals?:\/\//i.test(url)) url = 'https://' + url.replace(/^webcals?:\/\//i, '');
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new FeedError('feed_invalid');
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || url.length > 2000) {
    throw new FeedError('feed_invalid');
  }
  return parsed.toString();
}

/** Downloads one feed as text, with a timeout and a size cap. */
export async function fetchFeed(url: string, fetchImpl: typeof fetch = fetch): Promise<string> {
  let res: Response;
  try {
    res = await fetchImpl(url, {
      redirect: 'follow',
      headers: { Accept: 'text/calendar' },
      signal: AbortSignal.timeout(FEED_TIMEOUT_MS),
    });
  } catch {
    throw new FeedError('feed_unreachable');
  }
  if (!res.ok) throw new FeedError('feed_unreachable');
  const text = await res.text();
  if (text.length > MAX_FEED_BYTES) throw new FeedError('feed_invalid');
  if (!text.includes('BEGIN:VCALENDAR')) throw new FeedError('feed_invalid');
  return text;
}

export function parseCalendarName(ics: string): string {
  try {
    const root = new ICAL.Component(ICAL.parse(ics));
    const name = root.getFirstPropertyValue('x-wr-calname') ?? root.getFirstPropertyValue('name');
    return typeof name === 'string' && name.trim() ? name.trim().slice(0, 200) : 'Calendar';
  } catch {
    throw new FeedError('feed_invalid');
  }
}

export interface ReadEvent {
  id: string;
  title: string;
  startsAt: string;
  endsAt: string | null;
  allDay: boolean;
}

/**
 * The events of one calendar that overlap [from, to], recurring ones expanded.
 * Exceptions (moved single occurrences) replace their original occurrence.
 */
export function eventsInRange(ics: string, from: Date, to: Date): ReadEvent[] {
  let root: InstanceType<typeof ICAL.Component>;
  try {
    root = new ICAL.Component(ICAL.parse(ics));
  } catch {
    throw new FeedError('feed_invalid');
  }
  const parts = root.getAllSubcomponents('vevent').map((v) => new ICAL.Event(v));
  const masters = parts.filter((e) => !e.isRecurrenceException());
  const exceptions = parts.filter((e) => e.isRecurrenceException());
  const out: ReadEvent[] = [];

  for (const ev of masters) {
    if (!ev.startDate) continue;
    if (ev.isRecurring()) {
      for (const ex of exceptions) if (ex.uid === ev.uid) ev.relateException(ex);
      const it = ev.iterator();
      let next = it.next();
      let seen = 0;
      while (next && seen < MAX_OCCURRENCES) {
        seen++;
        const startJs = next.toJSDate();
        if (startJs >= to) break;
        const details = ev.getOccurrenceDetails(next);
        const item = details.item;
        // A cancelled single occurrence (STATUS:CANCELLED) is left out below.
        const start = details.startDate.toJSDate();
        const end = details.endDate ? details.endDate.toJSDate() : start;
        const status = String(item.component.getFirstPropertyValue('status') ?? '').toUpperCase();
        if (status !== 'CANCELLED' && end > from && start < to) {
          out.push(toRead(item, start, end, details.endDate?.isDate ?? details.startDate.isDate));
        }
        next = it.next();
      }
      continue;
    }
    const start = ev.startDate.toJSDate();
    const end = ev.endDate ? ev.endDate.toJSDate() : start;
    const status = String(ev.component.getFirstPropertyValue('status') ?? '').toUpperCase();
    if (status !== 'CANCELLED' && end >= from && start < to) {
      out.push(toRead(ev, start, end, ev.startDate.isDate));
    }
  }
  for (const ex of exceptions) {
    // An exception whose master is missing from the feed still shows.
    if (masters.some((m) => m.uid === ex.uid)) continue;
    if (!ex.startDate) continue;
    const start = ex.startDate.toJSDate();
    const end = ex.endDate ? ex.endDate.toJSDate() : start;
    if (end >= from && start < to) out.push(toRead(ex, start, end, ex.startDate.isDate));
  }
  return out.sort((a, b) => a.startsAt.localeCompare(b.startsAt));
}

function toRead(ev: InstanceType<typeof ICAL.Event>, start: Date, end: Date, allDay: boolean): ReadEvent {
  return {
    id: `${ev.uid}|${start.toISOString()}`,
    title: (ev.summary || 'Busy').slice(0, 300),
    startsAt: start.toISOString(),
    endsAt: end.toISOString(),
    allDay: Boolean(allDay),
  };
}
