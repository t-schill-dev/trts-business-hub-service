import type { Context } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import type { AppEnv } from '../app';
import { IDLE_SECONDS } from '../policy';

export const ACCESS_COOKIE = 'trts_session';
export const REFRESH_COOKIE = 'trts_refresh';

type Ctx = Context<AppEnv>;

function secure(c: Ctx) {
  return c.env.ENVIRONMENT !== 'local';
}

export function setSessionCookies(c: Ctx, accessToken: string, refreshToken: string) {
  const base = {
    httpOnly: true, // page scripts cannot read it
    secure: secure(c),
    sameSite: 'Strict' as const,
    path: '/',
    maxAge: IDLE_SECONDS,
  };
  setCookie(c, ACCESS_COOKIE, accessToken, base);
  setCookie(c, REFRESH_COOKIE, refreshToken, { ...base, path: '/api' });
}

export function clearSessionCookies(c: Ctx) {
  deleteCookie(c, ACCESS_COOKIE, { path: '/' });
  deleteCookie(c, REFRESH_COOKIE, { path: '/api' });
}

export function readAccessCookie(c: Ctx) {
  return getCookie(c, ACCESS_COOKIE);
}

export function readRefreshCookie(c: Ctx) {
  return getCookie(c, REFRESH_COOKIE);
}
