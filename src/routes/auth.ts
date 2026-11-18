import { Hono } from 'hono';
import type { AppEnv } from '../app';
import {
  clearSessionCookies,
  readAccessCookie,
  setSessionCookies,
} from '../lib/cookies';

import { DAILY_CODE_CAP } from '../policy';
import { limitSignInRequests } from '../middleware';
import { requestCodeRequest, verifyCodeRequest } from '../contract';

const NEUTRAL = {
  message: 'If this email has access, a code is on its way.',
};

export const authRoutes = new Hono<AppEnv>();
authRoutes.use('/request-code', limitSignInRequests);
authRoutes.use('/verify-code', limitSignInRequests);

/**
 * Always answers the same way, whether or not the email is invited, so the
 * portal never reveals who is a client. Only invited, active people get a code.
 */
authRoutes.post('/request-code', async (c) => {
  const { auth, directory, now } = c.get('deps');
  const parsed = requestCodeRequest.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: 'invalid_email' }, 400);
  const { email } = parsed.data;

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
  const parsed = verifyCodeRequest.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: 'invalid_code' }, 400);
  const { email, code } = parsed.data;

  const tokens = await auth.verifyCode(email, code);
  if (!tokens) return c.json({ error: 'invalid_code' }, 401);

  // A correct code is not enough: the person must still be invited and active.
  const person = await directory.findActivePersonByEmail(email);
  const admin = person ? null : await directory.findActiveAdminByEmail(email);
  if (!person && !admin) return c.json({ error: 'invalid_code' }, 401);

  // The email's account is the truth: relink when the record is missing or points at another id.
  if (person && person.authUserId !== tokens.authUserId) await directory.linkAuthUser('person', person.id, tokens.authUserId);
  if (admin && admin.authUserId !== tokens.authUserId) await directory.linkAuthUser('admin', admin.id, tokens.authUserId);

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
