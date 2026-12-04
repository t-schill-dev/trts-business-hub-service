import { Hono } from 'hono';
import type { AppEnv } from '../app';
import { requireAal2, requireAdmin } from '../middleware';
import { setSessionCookies } from '../lib/cookies';
import { addAuthenticatorRequest, authenticatorEnrollResponse, authenticatorListResponse, confirmAuthenticatorRequest, authenticatorStatusResponse, verifyAuthenticatorRequest } from '../contract';
import { checked } from '../lib/validate';
import { NameTakenError } from '../lib/supabaseAuth';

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
  // With several confirmed authenticators, the code is checked against each.
  const confirmed = await auth.getVerifiedTotpFactor(token);
  let tokens;
  if (confirmed) {
    tokens = await auth.verifyAnyTotp(token, code);
  } else {
    const factorId = parsed.data.factorId ?? '';
    if (!factorId) return c.json({ error: 'invalid_code' }, 400);
    tokens = await auth.verifyTotp(token, factorId, code);
  }
  if (!tokens) return c.json({ error: 'invalid_code' }, 401);
  setSessionCookies(c, tokens.accessToken, tokens.refreshToken);
  return c.json({ ok: true });
});

/**
 * Security tab (Settings). Every change needs the full gate (admin and aal2),
 * so a stolen emailed-code session cannot add or swap an authenticator.
 */
adminRoutes.get('/security/authenticators', requireAal2, async (c) => {
  const list = await c.get('deps').auth.listAuthenticators(c.get('accessToken'));
  return c.json(checked(authenticatorListResponse, { authenticators: list }));
});

/** Start adding another authenticator: returns a fresh QR code and secret (shown once). */
adminRoutes.post('/security/authenticators', requireAal2, async (c) => {
  const parsed = addAuthenticatorRequest.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: 'invalid_name' }, 400);
  try {
    const enrollment = await c.get('deps').auth.enrollTotp(c.get('accessToken'), parsed.data.name);
    return c.json(checked(authenticatorEnrollResponse, enrollment));
  } catch (err) {
    if (err instanceof NameTakenError) return c.json({ error: 'name_taken' }, 409);
    throw err;
  }
});

/** Finish adding: the new authenticator must produce a correct code first. */
adminRoutes.post('/security/authenticators/confirm', requireAal2, async (c) => {
  const parsed = confirmAuthenticatorRequest.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: 'invalid_code' }, 400);
  const tokens = await c.get('deps').auth.verifyTotp(c.get('accessToken'), parsed.data.factorId, parsed.data.code);
  if (!tokens) return c.json({ error: 'invalid_code' }, 401);
  setSessionCookies(c, tokens.accessToken, tokens.refreshToken);
  return c.json({ ok: true });
});

/** Remove one authenticator. The last confirmed one can never be removed. */
adminRoutes.delete('/security/authenticators/:id', requireAal2, async (c) => {
  const { auth } = c.get('deps');
  const token = c.get('accessToken');
  const id = c.req.param('id');
  const list = await auth.listAuthenticators(token);
  if (!list.some((a) => a.id === id)) return c.json({ error: 'not_found' }, 404);
  if (list.length < 2) return c.json({ error: 'last_authenticator' }, 409);
  if (!(await auth.removeAuthenticator(token, id))) return c.json({ error: 'remove_failed' }, 502);
  return c.json({ ok: true });
});

/** Placeholder behind the full gate (admin and aal2), proving the gate works. */
adminRoutes.get('/ping', requireAal2, (c) => c.json({ ok: true }));
