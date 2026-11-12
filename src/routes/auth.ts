import { Hono } from 'hono';
import type { AppEnv } from '../app';
import {
  clearSessionCookies,
  readAccessCookie,
  setSessionCookies,
} from '../lib/cookies';

/** Max code requests per person per day (plan R5). */
export const DAILY_CODE_CAP = 10;

const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,255}$/;
const NEUTRAL = {
  message: 'If this email has access, a code is on its way.',
};

export const authRoutes = new Hono<AppEnv>();

/**
 * Always answers the same way, whether or not the email is invited, so the
 * portal never reveals who is a client. Only invited, active people get a code.
 */
authRoutes.post('/request-code', async (c) => {
  const { auth, directory, now } = c.get('deps');
  const body = await c.req.json().catch(() => null);
  const email = typeof body?.email === 'string' ? body.email.trim().toLowerCase() : '';
  if (!EMAIL.test(email)) return c.json({ error: 'invalid_email' }, 400);

  try {
    const person = await directory.findActivePersonByEmail(email);
    const admin = person ? null : await directory.findActiveAdminByEmail(email);
    if (!person && !admin) return c.json(NEUTRAL, 202);

    const subject = person
      ? { personId: person.id, organizationId: person.organizationId }
      : { adminId: admin!.id };

    const dayStart = new Date(now());
    dayStart.setUTCHours(0, 0, 0, 0);
    const used = await directory.countCodeRequestsSince(subject, dayStart);
    if (used >= DAILY_CODE_CAP) {
      await directory.log('code_refused_cap', subject);
      return c.json(NEUTRAL, 202);
    }

    await directory.log('code_requested', subject);
    await auth.sendCode(email);
  } catch (err) {
    // Same answer on failure so errors cannot be used to probe emails.
    console.error('request-code failed:', err instanceof Error ? err.name : 'unknown');
  }
  return c.json(NEUTRAL, 202);
});

authRoutes.post('/verify-code', async (c) => {
  const { auth, directory } = c.get('deps');
  const body = await c.req.json().catch(() => null);
  const email = typeof body?.email === 'string' ? body.email.trim().toLowerCase() : '';
  const code = typeof body?.code === 'string' ? body.code.trim() : '';
  if (!EMAIL.test(email) || !/^\d{6}$/.test(code)) {
    return c.json({ error: 'invalid_code' }, 400);
  }

  const tokens = await auth.verifyCode(email, code);
  if (!tokens) return c.json({ error: 'invalid_code' }, 401);

  // A correct code is not enough: the person must still be invited and active.
  const person = await directory.findActivePersonByEmail(email);
  const admin = person ? null : await directory.findActiveAdminByEmail(email);
  if (!person && !admin) return c.json({ error: 'invalid_code' }, 401);

  if (person && !person.authUserId) await directory.linkAuthUser('person', person.id, tokens.authUserId);
  if (admin && !admin.authUserId) await directory.linkAuthUser('admin', admin.id, tokens.authUserId);

  await directory.log(
    'signed_in',
    person
      ? { personId: person.id, organizationId: person.organizationId }
      : { adminId: admin!.id },
  );

  setSessionCookies(c, tokens.accessToken, tokens.refreshToken);
  return c.json({ role: admin ? 'admin' : 'client' });
});

authRoutes.post('/sign-out', async (c) => {
  const { directory, verifyToken } = c.get('deps');
  const token = readAccessCookie(c);
  const session = token ? await verifyToken(token) : null;
  if (session) {
    const person = await directory.findActivePersonByAuthUser(session.authUserId);
    const admin = person ? null : await directory.findActiveAdminByAuthUser(session.authUserId);
    if (person) await directory.log('signed_out', { personId: person.id, organizationId: person.organizationId });
    else if (admin) await directory.log('signed_out', { adminId: admin.id });
  }
  clearSessionCookies(c);
  return c.json({ ok: true });
});
