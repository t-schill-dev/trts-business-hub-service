import { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../app';

// Documenso webhook (signature counts). Documenso POSTs one JSON event per
// action to POST /api/webhooks/documenso, with the secret set in its webhook
// settings sent back in the X-Documenso-Secret header. This route is public
// (no portal session): the shared secret is the only check, so it is compared
// in constant time and nothing is stored before it passes.
//
// Only the events that count signatures are kept; the rest are acknowledged
// and dropped. Stored fields: event type, document id, recipient id, time.
// No names, emails or document content.

export const documensoWebhookRoutes = new Hono<AppEnv>();

/** The events kept for counting. */
const COUNTED_EVENTS = new Set(['DOCUMENT_COMPLETED', 'RECIPIENT_SIGNED']);

const eventBody = z.object({
  event: z.string().min(1).max(80),
  createdAt: z.string().max(40).optional(),
  payload: z
    .object({
      id: z.union([z.number(), z.string()]),
      recipient: z.object({ id: z.union([z.number(), z.string()]) }).optional(),
    })
    .optional(),
});

/** Compare two strings without stopping at the first difference. */
export function sameSecret(given: string, expected: string): boolean {
  const enc = new TextEncoder();
  const a = enc.encode(given);
  const b = enc.encode(expected);
  let diff = a.length ^ b.length;
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  return diff === 0;
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((x) => x.toString(16).padStart(2, '0')).join('');
}

documensoWebhookRoutes.post('/documenso', async (c) => {
  const expected = c.env.DOCUMENSO_WEBHOOK_SECRET;
  if (!expected) {
    // Not set up yet: refuse everything, and say why in the log (name only).
    console.error('webhook refused: DOCUMENSO_WEBHOOK_SECRET is not set');
    return c.json({ error: 'not_configured' }, 503);
  }
  const given = c.req.header('X-Documenso-Secret') ?? '';
  if (!given || !sameSecret(given, expected)) {
    return c.json({ error: 'unauthorized' }, 401);
  }

  // Hash the raw body first: Documenso retries send the same bytes, so the
  // same event is stored once.
  const raw = await c.req.text();
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return c.json({ error: 'invalid_input' }, 400);
  }
  const parsed = eventBody.safeParse(json);
  if (!parsed.success) return c.json({ error: 'invalid_input' }, 400);
  const event = parsed.data;

  if (!COUNTED_EVENTS.has(event.event)) return c.json({ ok: true, stored: false });
  if (!event.payload) return c.json({ error: 'invalid_input' }, 400);

  const occurredAt = event.createdAt ? new Date(event.createdAt) : c.get('deps').now();
  if (Number.isNaN(occurredAt.getTime())) return c.json({ error: 'invalid_input' }, 400);

  const result = await c.get('deps').db.rpc<{ stored: boolean }>('documenso_event_record', {
    dedupeKey: await sha256Hex(raw),
    eventType: event.event,
    documentId: String(event.payload.id),
    recipientId: event.payload.recipient ? String(event.payload.recipient.id) : null,
    occurredAt: occurredAt.toISOString(),
  });
  return c.json({ ok: true, stored: result.stored });
});
