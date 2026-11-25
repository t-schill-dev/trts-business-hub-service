import { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../app';
import { DbError } from '../lib/db';

// Public lead intake: the website contact form and the price estimator post
// here. No portal session. Protection, in order: allowed website origins only
// (LEAD_ALLOWED_ORIGINS), a hidden honeypot field, Cloudflare Turnstile
// (TURNSTILE_SECRET) and an optional rate limiter (LEAD_RATE_LIMIT). A lead
// never gets portal access; it lands in the CRM as a lead or a note.

export const leadRoutes = new Hono<AppEnv>();

const body = z.object({
  name: z.string().trim().min(1).max(200),
  email: z.string().trim().min(3).max(320),
  organization: z.string().trim().max(200).optional(),
  message: z.string().trim().max(3900).optional(),
  source: z.enum(['website_form', 'price_estimator']),
  /** Price estimator answers, kept as text in the lead's note. */
  estimate: z.string().trim().max(1500).optional(),
  /** Honeypot: people leave it empty; bots fill it. */
  website: z.string().max(500).optional(),
  captchaToken: z.string().max(4000).optional(),
});

export type VerifyCaptcha = (token: string, ip: string | null, secret: string) => Promise<boolean>;

export const verifyTurnstile: VerifyCaptcha = async (token, ip, secret) => {
  const form = new URLSearchParams({ secret, response: token });
  if (ip) form.set('remoteip', ip);
  const res = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', { method: 'POST', body: form });
  if (!res.ok) return false;
  const j = (await res.json()) as { success?: boolean };
  return j.success === true;
};

function allowedOrigin(env: AppEnv['Bindings'], origin: string | undefined): string | null {
  if (!origin) return null;
  const list = (env.LEAD_ALLOWED_ORIGINS ?? '').split(',').map((x) => x.trim().replace(/\/$/, '')).filter(Boolean);
  return list.includes(origin) ? origin : null;
}

leadRoutes.options('/leads', (c) => {
  const origin = allowedOrigin(c.env, c.req.header('origin'));
  if (!origin) return c.body(null, 403);
  return c.body(null, 204, {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  });
});

leadRoutes.post('/leads', async (c) => {
  const origin = allowedOrigin(c.env, c.req.header('origin'));
  if (!origin) return c.json({ error: 'forbidden' }, 403);
  const cors = { 'Access-Control-Allow-Origin': origin, Vary: 'Origin' };
  const secret = c.env.TURNSTILE_SECRET;
  if (!secret) {
    console.error('lead intake refused: TURNSTILE_SECRET is not set');
    return c.json({ error: 'not_configured' }, 503, cors);
  }
  const ip = c.req.header('cf-connecting-ip') ?? null;
  const limiter = c.env.LEAD_RATE_LIMIT;
  if (limiter && !(await limiter.limit({ key: ip ?? 'unknown' })).success) {
    return c.json({ error: 'rate_limited' }, 429, cors);
  }
  let json: unknown;
  try {
    json = await c.req.json();
  } catch {
    return c.json({ error: 'invalid_input' }, 400, cors);
  }
  const parsed = body.safeParse(json);
  if (!parsed.success) return c.json({ error: 'invalid_input' }, 400, cors);
  const b = parsed.data;
  // A filled honeypot looks like success to the bot; nothing is stored.
  if (b.website) return c.json({ ok: true }, 200, cors);

  const verify = c.get('deps').verifyCaptcha ?? verifyTurnstile;
  if (!b.captchaToken || !(await verify(b.captchaToken, ip, secret))) {
    return c.json({ error: 'captcha_failed' }, 400, cors);
  }
  const message = [b.message, b.estimate ? `Estimator answers: ${b.estimate}` : null].filter(Boolean).join('\n\n') || null;
  try {
    await c.get('deps').db.rpc('crm_intake_lead', {
      name: b.name,
      email: b.email,
      organization: b.organization ?? null,
      message: message ? message.slice(0, 3900) : null,
      source: b.source,
    });
  } catch (err) {
    if (err instanceof DbError) return c.json({ error: 'invalid_input' }, 400, cors);
    throw err;
  }
  return c.json({ ok: true }, 200, cors);
});
