import { Hono } from 'hono';
import type { AppEnv } from '../app';
import { requireAal2, requireAdmin } from '../middleware';
import { setSessionCookies } from '../lib/cookies';
import { authenticatorEnrollResponse, authenticatorStatusResponse, verifyAuthenticatorRequest } from '../contract';
import { checked } from '../lib/validate';

export const adminRoutes = new Hono<AppEnv>();
adminRoutes.use('*', requireAdmin);

/** Where is this admin with the authenticator step? */
adminRoutes.get('/mfa', async (c) => {
  const factor = await c.get('deps').auth.getVerifiedTotpFactor(c.get('accessToken'));
  return c.json(checked(authenticatorStatusResponse, { enrolled: factor !== null, secondStepDone: c.get('session').aal === 'aal2' }));
});

/** First-time setup: returns the QR code to scan. Refused once a factor is confirmed. */
adminRoutes.post('/mfa/enroll', async (c) => {
  const { auth } = c.get('deps');
  const token = c.get('accessToken');
  if ((await auth.getVerifiedTotpFactor(token)) !== null) {
    return c.json({ error: 'already_enrolled' }, 409);
  }
  const enrollment = await auth.enrollTotp(token);
  return c.json(checked(authenticatorEnrollResponse, enrollment));
});

/**
 * Check the 6-digit authenticator code. Used both to finish setup and at each
 * later admin sign-in. A correct code upgrades the session to aal2.
 */
adminRoutes.post('/mfa/verify', async (c) => {
  const { auth } = c.get('deps');
  const token = c.get('accessToken');
  const parsed = verifyAuthenticatorRequest.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: 'invalid_code' }, 400);
  const { code } = parsed.data;

  // Prefer the confirmed factor; only fall back to the one just enrolled.
  const confirmed = await auth.getVerifiedTotpFactor(token);
  const factorId = confirmed ?? (parsed.data.factorId ?? '');
  if (!factorId) return c.json({ error: 'invalid_code' }, 400);

  const tokens = await auth.verifyTotp(token, factorId, code);
  if (!tokens) return c.json({ error: 'invalid_code' }, 401);
  setSessionCookies(c, tokens.accessToken, tokens.refreshToken);
  return c.json({ ok: true });
});

/** Placeholder behind the full gate (admin and aal2), proving the gate works. */
adminRoutes.get('/ping', requireAal2, (c) => c.json({ ok: true }));
