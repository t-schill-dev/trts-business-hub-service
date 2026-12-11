import { forgetThisDevice } from '../lib/trustedDevice';
import { Hono } from 'hono';
import type { AppEnv } from '../app';
import {
  clearSessionCookies,
  readAccessCookie,
  setSessionCookies,
} from '../lib/cookies';

import { DAILY_CODE_CAP, MAX_WRONG_CODES } from '../policy';
import { limitSignInRequests } from '../middleware';
import { signInCaptchaPasses } from '../lib/signInCaptcha';
import { requestCodeRequest, testSignInRequest, testSignInResponse, verifyCodeRequest } from '../contract';
import { checked } from '../lib/validate';
import { TEST_MODE_SECONDS } from '../policy';
import { clearTestCookie, setTestCookie, signClaim, signingKey, testModeAllowed } from '../lib/testMode';

const NEUTRAL = {
  message: 'If this email has access, a code is on its way.',
};

export const authRoutes = new Hono<AppEnv>();
authRoutes.use('/request-code', limitSignInRequests);
authRoutes.use('/verify-code', limitSignInRequests);
authRoutes.use('/test-sign-in', limitSignInRequests);

/**
 * Always answers the same way, whether or not the email is invited, so the
 * portal never reveals who is a client. Only invited, active people get a code.
 */
authRoutes.post('/request-code', async (c) => {
  const { auth, directory, now } = c.get('deps');
  const parsed = requestCodeRequest.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: 'invalid_email' }, 400);
  const { email, turnstileToken } = parsed.data;
  // The bot check comes before anything is looked up or sent, and answers the same for every email.
  if (!(await signInCaptchaPasses(c, turnstileToken))) return c.json({ error: 'captcha_failed' }, 403);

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
    // Sign-ups are off, so the email needs an account before a code can be sent.
    // Staff added in Settings have none until their first sign-in.
    if (admin && !admin.authUserId) await auth.ensureUser(email);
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

  // A correct code is not enough: the person must still be invited and active, and the account must not have
  // used up its wrong tries for this code. Supabase is always asked, so an unknown email, a locked account and a
  // wrong code answer alike (same 401, same work), and a locked account learns nothing from a lucky guess.
  const person = await directory.findActivePersonByEmail(email);
  const admin = person ? null : await directory.findActiveAdminByEmail(email);
  const subject = person
    ? { personId: person.id, organizationId: person.organizationId }
    : admin
      ? { adminId: admin.id }
      : null;
  const locked = subject ? (await directory.wrongCodesSinceLastRequest(subject)) >= MAX_WRONG_CODES : false;

  const tokens = await auth.verifyCode(email, code);
  if (!tokens || !subject || locked) {
    // Count a wrong code (not once the account is locked, so the log cannot grow without end).
    if (!tokens && subject && !locked) await directory.log('code_failed', subject).catch(() => undefined);
    return c.json({ error: 'invalid_code' }, 401);
  }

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

/**
 * Test mode only (ENVIRONMENT=local, TEST_MODE=on, localhost; see src/lib/testMode.ts).
 * Signs in an active person or admin by email without the code or the
 * authenticator. Answers 404 wherever test mode is off, as if it did not exist.
 */
authRoutes.post('/test-sign-in', async (c) => {
  if (!testModeAllowed(c.env, c.req.url)) return c.json({ error: 'not_found' }, 404);
  const { directory, now } = c.get('deps');
  const parsed = testSignInRequest.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: 'invalid_input' }, 400);
  const { email } = parsed.data;

  const person = await directory.findActivePersonByEmail(email);
  const admin = person ? null : await directory.findActiveAdminByEmail(email);
  if (!person && !admin) return c.json({ error: 'invalid_code' }, 401);

  const exp = Math.floor(now().getTime() / 1000) + TEST_MODE_SECONDS;
  setTestCookie(c, await signClaim(signingKey(c.env), { kind: person ? 'person' : 'admin', email, exp }));
  // A real session cookie from an earlier sign-in would be confusing next to it.
  clearSessionCookies(c);
  console.log('test mode sign-in:', person ? 'client' : 'admin');
  return c.json(checked(testSignInResponse, { role: admin ? 'admin' : 'client' }));
});

authRoutes.post('/sign-out', async (c) => {
  clearTestCookie(c);
  forgetThisDevice(c); // signing out on purpose ends the once-a-day trust on this browser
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
