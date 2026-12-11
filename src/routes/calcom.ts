import { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../app';
import { sameSecret } from './documenso';

// Cal.com webhook (booked calls). Cal.com POSTs one JSON event per booking
// action to POST /api/webhooks/calcom and signs the raw body with the secret
// set in its webhook settings (HMAC SHA-256, hex, in x-cal-signature-256).
// The route is public (no portal session): the signature is the only check, so
// it is verified in constant time before anything is read or stored.
//
// Stored: the attendee's name and email (to find or create the contact), the
// call time and title, the booking note and the source field. A booking made
// by someone new creates a lead; a known email is added to that contact.

export const calcomWebhookRoutes = new Hono<AppEnv>();

const HANDLED = ['BOOKING_CREATED', 'BOOKING_RESCHEDULED', 'BOOKING_CANCELLED'] as const;

const answer = z.object({ value: z.unknown() }).partial();
const envelope = z.object({ triggerEvent: z.string().min(1).max(80), payload: z.unknown().optional() });
const eventBody = z.object({
  triggerEvent: z.string().min(1).max(80),
  payload: z
    .object({
      uid: z.string().min(1).max(200),
      rescheduleUid: z.string().max(200).nullish(),
      title: z.string().max(300).nullish(),
      startTime: z.string().max(40),
      endTime: z.string().max(40).nullish(),
      attendees: z.array(z.object({ name: z.string().max(200).nullish(), email: z.string().max(320) })).min(1),
      responses: z.record(z.string(), answer).nullish(),
      additionalNotes: z.string().max(4000).nullish(),
    })
    .optional(),
});

async function signatureHex(secret: string, text: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(text));
  return [...new Uint8Array(sig)].map((x) => x.toString(16).padStart(2, '0')).join('');
}

const text = (v: unknown, max: number): string | null => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);

calcomWebhookRoutes.post('/calcom', async (c) => {
  const secret = c.env.CALCOM_WEBHOOK_SECRET;
  if (!secret) {
    console.error('webhook refused: CALCOM_WEBHOOK_SECRET is not set');
    return c.json({ error: 'not_configured' }, 503);
  }
  const raw = await c.req.text();
  const given = (c.req.header('x-cal-signature-256') ?? '').toLowerCase();
  if (!given || !sameSecret(given, await signatureHex(secret, raw))) {
    return c.json({ error: 'unauthorized' }, 401);
  }

  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return c.json({ error: 'invalid_input' }, 400);
  }
  // Other events (for example the test ping, whose payload has no booking id)
  // are acknowledged and dropped before the booking fields are checked.
  const head = envelope.safeParse(json);
  if (!head.success) return c.json({ error: 'invalid_input' }, 400);
  if (!(HANDLED as readonly string[]).includes(head.data.triggerEvent)) return c.json({ ok: true, stored: false });
  const parsed = eventBody.safeParse(json);
  if (!parsed.success) return c.json({ error: 'invalid_input' }, 400);
  const { triggerEvent, payload } = parsed.data;
  if (!payload) return c.json({ error: 'invalid_input' }, 400);
  const startsAt = new Date(payload.startTime);
  if (Number.isNaN(startsAt.getTime())) return c.json({ error: 'invalid_input' }, 400);

  const who = payload.attendees[0]!;
  const r = payload.responses ?? {};
  const links = await c.get('deps').db.rpc<{ slug: string; label: string }[]>('crm_link_labels', {});
  const rawSource = text(r.source?.value, 60);
  const linked = rawSource ? links.find((l) => l.slug === rawSource.toLowerCase()) : undefined;

  const result = await c.get('deps').db.rpc<{ stored: boolean }>('crm_calcom_event', {
    event: triggerEvent,
    uid: payload.uid,
    rescheduleUid: payload.rescheduleUid ?? null,
    title: payload.title ?? null,
    startsAt: startsAt.toISOString(),
    endsAt: payload.endTime && !Number.isNaN(new Date(payload.endTime).getTime()) ? new Date(payload.endTime).toISOString() : null,
    attendeeName: who.name ?? null,
    attendeeEmail: who.email,
    notes: text(r.notes?.value, 3900) ?? payload.additionalNotes ?? null,
    source: linked ? linked.label : rawSource ? `Cal.com (${rawSource})` : 'Cal.com booking',
  });
  return c.json({ ok: true, stored: result.stored });
});
