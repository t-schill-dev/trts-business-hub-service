// "Trusted device": after a correct authenticator code, this browser skips the authenticator step for the next
// 24 hours (TRUSTED_DEVICE_SECONDS), so the emailed code alone signs an admin back in after the 30-minute idle
// sign-out. The cookie is HttpOnly, SameSite=Strict, signed with a key only the API knows, tied to one sign-in
// account, and fixed at 24 hours from the last correct code (using the portal does not extend it).
//
// What it does NOT cover: changing authenticators or recovery codes (Settings > Sign-in security) still needs a
// fresh authenticator code in the current session (requireFreshAal2), and the sensitive actions that already ask
// for a code (remove a person, change the approver, change the people limit) still ask. Signing out, removing an
// authenticator and using a recovery code all end the trust on that browser.

import type { Context } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import type { AppEnv } from '../app';
import { TRUSTED_DEVICE_SECONDS } from '../policy';
import { sameBytes } from './testMode';

export const TRUST_COOKIE = 'trts_device';

const enc = new TextEncoder();
const key = (c: Context<AppEnv>) => `trusted-device:${c.env.SUPABASE_SERVICE_KEY}`;

const b64url = (bytes: Uint8Array) => {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};
const fromB64url = (s: string) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (ch) => ch.charCodeAt(0));

async function sign(secret: string, data: string): Promise<Uint8Array> {
  const k = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', k, enc.encode(data)));
}

/** Remember this browser for 24 hours, after a correct authenticator code. */
export async function trustThisDevice(c: Context<AppEnv>, authUserId: string, nowMs: number): Promise<void> {
  if (typeof c.env.SUPABASE_SERVICE_KEY !== 'string' || !c.env.SUPABASE_SERVICE_KEY) return;
  const body = b64url(enc.encode(JSON.stringify({ u: authUserId, exp: Math.floor(nowMs / 1000) + TRUSTED_DEVICE_SECONDS })));
  setCookie(c, TRUST_COOKIE, `${body}.${b64url(await sign(key(c), body))}`, {
    httpOnly: true,
    secure: c.env.ENVIRONMENT !== 'local',
    sameSite: 'Strict',
    path: '/api',
    maxAge: TRUSTED_DEVICE_SECONDS,
  });
}

/** Is this browser trusted for this sign-in account right now? */
export async function deviceIsTrusted(c: Context<AppEnv>, authUserId: string, nowMs: number): Promise<boolean> {
  const value = getCookie(c, TRUST_COOKIE);
  if (!value || typeof c.env.SUPABASE_SERVICE_KEY !== 'string' || !c.env.SUPABASE_SERVICE_KEY) return false;
  const [body, sig] = value.split('.');
  if (!body || !sig) return false;
  try {
    if (!sameBytes(fromB64url(sig), await sign(key(c), body))) return false;
    const claim = JSON.parse(new TextDecoder().decode(fromB64url(body))) as { u?: unknown; exp?: unknown };
    return claim.u === authUserId && typeof claim.exp === 'number' && claim.exp * 1000 > nowMs;
  } catch {
    return false;
  }
}

export function forgetThisDevice(c: Context<AppEnv>): void {
  deleteCookie(c, TRUST_COOKIE, { path: '/api' });
}
