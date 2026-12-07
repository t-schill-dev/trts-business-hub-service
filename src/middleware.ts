import type { MiddlewareHandler } from 'hono';
import type { AppEnv } from './app';
import {
  clearSessionCookies,
  readAccessCookie,
  readRefreshCookie,
  setSessionCookies,
} from './lib/cookies';
import { deviceIsTrusted } from './lib/trustedDevice';
import { clearTestCookie, readClaim, readTestCookie, signingKey, testModeAllowed } from './lib/testMode';

export const securityHeaders: MiddlewareHandler<AppEnv> = async (c, next) => {
  await next();
  c.header('X-Content-Type-Options', 'nosniff');
  c.header('Referrer-Policy', 'no-referrer');
  c.header('Cache-Control', 'no-store');
  c.header('X-Robots-Tag', 'noindex, nofollow');
  c.header('Strict-Transport-Security', 'max-age=31536000');
};

/**
 * Per visitor address limit on sign-in requests (see AUTH_REQUESTS_PER_MINUTE).
 * Cloudflare sets CF-Connecting-IP; the limiter is missing only in local tests.
 */
export const limitSignInRequests: MiddlewareHandler<AppEnv> = async (c, next) => {
  const limiter = c.env.AUTH_RATE_LIMIT;
  if (limiter) {
    const ip = c.req.header('CF-Connecting-IP') ?? 'unknown';
    const { success } = await limiter.limit({ key: `sign-in:${ip}` });
    if (!success) return c.json({ error: 'too_many_requests' }, 429);
  }
  await next();
};

/**
 * Cookies are SameSite=Strict already. As a second guard against cross-site
 * form posts, every write must be JSON (a plain HTML form cannot send that).
 */
export const requireJsonForWrites: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(c.req.method)) {
    const type = c.req.header('Content-Type') ?? '';
    if (!type.toLowerCase().startsWith('application/json')) {
      return c.json({ error: 'json_required' }, 415);
    }
  }
  await next();
};

/**
 * Every protected request: valid session token (refreshed from the refresh
 * cookie when needed), then the person must still be active in the database.
 * Removing a person takes effect on their very next request.
 */
export const requireSession: MiddlewareHandler<AppEnv> = async (c, next) => {
  const deps = c.get('deps');

  // Test mode (your own computer only, see src/lib/testMode.ts). Anywhere
  // else the test cookie is ignored and normal sign-in applies.
  const testValue = readTestCookie(c);
  if (testValue) {
    const claim = testModeAllowed(c.env, c.req.url)
      ? await readClaim(signingKey(c.env), testValue, deps.now().getTime())
      : null;
    if (!claim) {
      clearTestCookie(c);
    } else {
      // Still checked against the database on every request, like a real session.
      const person = claim.kind === 'person' ? await deps.directory.findActivePersonByEmail(claim.email) : null;
      const admin = claim.kind === 'admin' ? await deps.directory.findActiveAdminByEmail(claim.email) : null;
      const who = person ?? admin;
      if (!who) {
        clearTestCookie(c);
        return c.json({ error: 'access_removed' }, 403);
      }
      c.set('session', { authUserId: who.authUserId ?? `test-mode:${who.id}`, email: who.email, aal: admin ? 'aal2' : 'aal1' });
      c.set('accessToken', '');
      c.set('person', person);
      c.set('admin', admin);
      c.set('testMode', true);
      return next();
    }
  }
  let token = readAccessCookie(c);
  let session = token ? await deps.verifyToken(token) : null;

  if (!session) {
    const refresh = readRefreshCookie(c);
    const renewed = refresh ? await deps.auth.refresh(refresh) : null;
    if (renewed) {
      session = await deps.verifyToken(renewed.accessToken);
      if (session) {
        token = renewed.accessToken;
        setSessionCookies(c, renewed.accessToken, renewed.refreshToken);
      }
    }
  } else if (token) {
    // Sliding 30-minute idle window: renew cookie lifetime on real use.
    const refresh = readRefreshCookie(c);
    if (refresh) setSessionCookies(c, token, refresh);
  }

  if (!session) {
    clearSessionCookies(c);
    return c.json({ error: 'not_signed_in' }, 401);
  }

  const [person, admin] = await Promise.all([
    deps.directory.findActivePersonByAuthUser(session.authUserId),
    deps.directory.findActiveAdminByAuthUser(session.authUserId),
  ]);
  if (!person && !admin) {
    clearSessionCookies(c);
    return c.json({ error: 'access_removed' }, 403);
  }

  c.set('session', session);
  // Emailed code only, but this browser passed the authenticator in the last 24 hours (once-a-day rule).
  if (admin && session.aal !== 'aal2' && (await deviceIsTrusted(c, session.authUserId, deps.now().getTime()))) c.set('trusted', true);
  c.set('accessToken', token as string);
  c.set('person', person);
  c.set('admin', admin);
  await next();
};

/** Client-only routes (Home, Getting started). Admins get 403. */
export const requireClient: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (!c.get('person')) return c.json({ error: 'forbidden' }, 403);
  await next();
};

/** Admin-only routes. Clients get 403, whatever they try. */
export const requireAdmin: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (!c.get('admin')) return c.json({ error: 'forbidden' }, 403);
  await next();
};

/**
 * Admin data needs the authenticator step (aal2) as well as the emailed code (R8).
 * Put this in front of every admin data route.
 */
export const requireAal2: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (c.get('session').aal !== 'aal2' && !c.get('trusted')) return c.json({ error: 'second_step_required' }, 403);
  await next();
};

/**
 * Changing sign-in security (authenticators, recovery codes) needs the authenticator code in THIS session, not
 * just a trusted browser: a stolen emailed code on a trusted browser must not be able to swap authenticators.
 */
export const requireFreshAal2: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (c.get('session').aal !== 'aal2') return c.json({ error: 'second_step_required' }, 403);
  await next();
};

/** Changes to CRM records: the owner only. The assistant reads everything and changes nothing. */
export const requireOwner: MiddlewareHandler<AppEnv> = async (c, next) => {
  if ((c.get('admin')?.role ?? 'owner') !== 'owner') return c.json({ error: 'forbidden' }, 403);
  await next();
};
