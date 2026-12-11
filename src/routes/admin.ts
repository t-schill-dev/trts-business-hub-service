import { Hono } from 'hono';
import type { AppEnv } from '../app';
import { requireAal2, requireAdmin, requireFreshAal2 } from '../middleware';
import { forgetThisDevice, trustThisDevice } from '../lib/trustedDevice';
import { clearSessionCookies, setSessionCookies } from '../lib/cookies';
import { hashCode, makeCode, normalizeCode, RECOVERY_CODE_COUNT } from '../lib/recoveryCodes';
import { recoveryCodesResponse, recoveryStatusResponse, useRecoveryCodeRequest, addAuthenticatorRequest, authenticatorEnrollResponse, authenticatorListResponse, confirmAuthenticatorRequest, authenticatorStatusResponse, verifyAuthenticatorRequest } from '../contract';
import { checked } from '../lib/validate';
import { NameTakenError } from '../lib/supabaseAuth';

export const adminRoutes = new Hono<AppEnv>();
adminRoutes.use('*', requireAdmin);

/** Where is this admin with the authenticator step? */
adminRoutes.get('/mfa', async (c) => {
  const factor = await c.get('deps').auth.getVerifiedTotpFactor(c.get('accessToken'));
  return c.json(checked(authenticatorStatusResponse, { enrolled: factor !== null, secondStepDone: c.get('session').aal === 'aal2' || c.get('trusted') === true, fresh: c.get('session').aal === 'aal2' }));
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
  await trustThisDevice(c, c.get('session').authUserId, c.get('deps').now().getTime());
  return c.json({ ok: true });
});

/**
 * Security tab (Settings). Every change needs the full gate (admin and aal2),
 * so a stolen emailed-code session cannot add or swap an authenticator.
 */
adminRoutes.get('/security/authenticators', requireFreshAal2, async (c) => {
  const list = await c.get('deps').auth.listAuthenticators(c.get('accessToken'));
  return c.json(checked(authenticatorListResponse, { authenticators: list }));
});

/** Start adding another authenticator: returns a fresh QR code and secret (shown once). */
adminRoutes.post('/security/authenticators', requireFreshAal2, async (c) => {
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
adminRoutes.post('/security/authenticators/confirm', requireFreshAal2, async (c) => {
  const parsed = confirmAuthenticatorRequest.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: 'invalid_code' }, 400);
  const tokens = await c.get('deps').auth.verifyTotp(c.get('accessToken'), parsed.data.factorId, parsed.data.code);
  if (!tokens) return c.json({ error: 'invalid_code' }, 401);
  setSessionCookies(c, tokens.accessToken, tokens.refreshToken);
  return c.json({ ok: true });
});

/** Remove one authenticator. The last confirmed one can never be removed. */
adminRoutes.delete('/security/authenticators/:id', requireFreshAal2, async (c) => {
  const { auth } = c.get('deps');
  const token = c.get('accessToken');
  const id = c.req.param('id');
  const list = await auth.listAuthenticators(token);
  if (!list.some((a) => a.id === id)) return c.json({ error: 'not_found' }, 404);
  if (list.length < 2) return c.json({ error: 'last_authenticator' }, 409);
  if (!(await auth.removeAuthenticator(token, id))) return c.json({ error: 'remove_failed' }, 502);
  forgetThisDevice(c);
  return c.json({ ok: true });
});

/** How many recovery codes are left (never the codes themselves). */
adminRoutes.get('/security/recovery-codes', requireFreshAal2, async (c) => {
  const st = await c.get('deps').db.rpc<{ remaining: number; createdAt: string | null }>('recovery_codes_status', {
    adminId: c.get('admin')!.id,
  });
  return c.json(checked(recoveryStatusResponse, st));
});

/** Make a new set. Voids the old one. The codes are shown this once and never again. */
adminRoutes.post('/security/recovery-codes', requireFreshAal2, async (c) => {
  const adminId = c.get('admin')!.id;
  const secret = c.env.SUPABASE_SERVICE_KEY;
  const codes = Array.from({ length: RECOVERY_CODE_COUNT }, makeCode);
  const hashes = await Promise.all(codes.map((code) => hashCode(code, adminId, secret)));
  await c.get('deps').db.rpc('recovery_codes_replace', { adminId, hashes, now: c.get('deps').now().toISOString() });
  return c.json(checked(recoveryCodesResponse, { codes }));
});

/**
 * Lost authenticator: after the emailed code (aal1), one recovery code removes
 * every authenticator and ends all sessions. The code never grants admin access
 * itself: only a newly confirmed authenticator does. Five wrong tries lock it
 * for 15 minutes. The admin address gets a notice.
 */
adminRoutes.post('/recovery/use', async (c) => {
  const { auth, db, mailer, now } = c.get('deps');
  const admin = c.get('admin')!;
  const parsed = useRecoveryCodeRequest.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success || normalizeCode(parsed.data.code).length !== 10) return c.json({ error: 'invalid_code' }, 400);
  const hash = await hashCode(parsed.data.code, admin.id, c.env.SUPABASE_SERVICE_KEY);
  const { result } = await db.rpc<{ result: 'ok' | 'invalid' | 'locked' }>('recovery_code_use', {
    adminId: admin.id,
    hash,
    now: now().toISOString(),
  });
  if (result === 'locked') return c.json({ error: 'locked' }, 429);
  if (result !== 'ok') return c.json({ error: 'invalid_code' }, 401);

  const authUserId = c.get('session').authUserId;
  await auth.removeAllAuthenticators(authUserId);
  await auth.signOutEverywhere(authUserId);
  clearSessionCookies(c);
  forgetThisDevice(c);
  try {
    await mailer?.sendRecoveryNotice({ to: admin.email, idempotencyKey: `recovery-${admin.id}-${now().getTime()}` });
  } catch {
    // The recovery itself worked; a failed notice must not undo it.
    console.error('recovery notice failed');
  }
  return c.json({ ok: true });
});

/** Placeholder behind the full gate (admin and aal2), proving the gate works. */
adminRoutes.get('/ping', requireAal2, (c) => c.json({ ok: true }));
