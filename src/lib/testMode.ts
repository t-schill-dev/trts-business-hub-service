// Test mode: sign in without the emailed code or the authenticator, so the
// owner can click through the screens on their own computer.
//
// It is OFF unless all of these are true, checked on every request:
// - ENVIRONMENT is local (only .dev.vars on your computer sets that);
// - TEST_MODE is "on" (also only in .dev.vars);
// - the request came to localhost or 127.0.0.1.
// A deployed Worker (dev previews, uat, prod) never has ENVIRONMENT local and
// is never reached on localhost, so test mode cannot switch on there.
//
// Signing in still needs the email of a person or admin who is active in the
// database, and removing that person still locks them out on the next request.
// Admins get the authenticator step marked as done; actions that ask for the
// authenticator code again (remove a person, change the approver, change the
// people limit) do not work in test mode. Test cookies are signed with the
// Supabase service key, which only the API knows.

import type { Context } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import type { Bindings } from '../env';
import type { AppEnv } from '../app';
import { TEST_MODE_HOSTS, TEST_MODE_SECONDS } from '../policy';

export const TEST_COOKIE = 'trts_test';

export type TestKind = 'admin' | 'person';
export interface TestClaim {
  kind: TestKind;
  email: string;
  /** Unix seconds. */
  exp: number;
}

/** Is test mode on for this request? See the rules at the top of this file. */
export function testModeAllowed(env: Bindings, requestUrl: string): boolean {
  if (env.ENVIRONMENT !== 'local' || env.TEST_MODE !== 'on') return false;
  if (typeof env.SUPABASE_SERVICE_KEY !== 'string' || !env.SUPABASE_SERVICE_KEY) return false;
  try {
    return (TEST_MODE_HOSTS as readonly string[]).includes(new URL(requestUrl).hostname.toLowerCase());
  } catch {
    return false;
  }
}

/** The key test cookies are signed with. */
export const signingKey = (env: Bindings) => `test-mode:${env.SUPABASE_SERVICE_KEY}`;

const enc = new TextEncoder();

function b64url(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromB64url(s: string): Uint8Array {
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(bin, (ch) => ch.charCodeAt(0));
}

async function hmac(key: string, data: string): Promise<Uint8Array> {
  const k = await crypto.subtle.importKey('raw', enc.encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', k, enc.encode(data)));
}

/** Same length and same bytes, without stopping at the first difference. */
export function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

export async function signClaim(key: string, claim: TestClaim): Promise<string> {
  const body = b64url(enc.encode(JSON.stringify(claim)));
  return `${body}.${b64url(await hmac(key, body))}`;
}

export async function readClaim(key: string, value: string, nowMs: number): Promise<TestClaim | null> {
  const [body, sig] = value.split('.');
  if (!body || !sig) return null;
  try {
    if (!sameBytes(fromB64url(sig), await hmac(key, body))) return null;
    const claim = JSON.parse(new TextDecoder().decode(fromB64url(body))) as Partial<TestClaim>;
    if (claim.kind !== 'admin' && claim.kind !== 'person') return null;
    if (typeof claim.email !== 'string' || typeof claim.exp !== 'number') return null;
    if (claim.exp * 1000 <= nowMs) return null;
    return { kind: claim.kind, email: claim.email, exp: claim.exp };
  } catch {
    return null;
  }
}

type AnyCtx = Context<AppEnv>;

export function setTestCookie(c: AnyCtx, value: string) {
  setCookie(c, TEST_COOKIE, value, {
    httpOnly: true,
    secure: false, // localhost only (http)
    sameSite: 'Strict',
    path: '/',
    maxAge: TEST_MODE_SECONDS,
  });
}

export function readTestCookie(c: AnyCtx) {
  return getCookie(c, TEST_COOKIE);
}

export function clearTestCookie(c: AnyCtx) {
  deleteCookie(c, TEST_COOKIE, { path: '/' });
}
