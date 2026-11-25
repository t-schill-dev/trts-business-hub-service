// Test mode: sign in without the emailed code or the authenticator, so the
// owner can click through the screens on a preview link.
//
// It is OFF unless all of these are true, checked on every request:
// - the Worker secret TEST_MODE_KEY is set (at least TEST_MODE_MIN_KEY_LENGTH
//   characters). Deleting the secret turns test mode off and ends every test
//   session at once, because each test cookie is signed with that key;
// - the environment is not prod;
// - the request came in on a Cloudflare preview address (*.workers.dev), never
//   the portal address in PORTAL_URL. On the portal address the cookie is
//   ignored and the test sign-in answers 404.
//
// Signing in still needs the key, typed on the sign-in page, and the email of
// a person or admin who is active in the database. Removing that person still
// locks them out on the next request. Admins get the authenticator step marked
// as done; actions that ask for the authenticator code again (remove a person,
// change the approver, change the people limit) do not work in test mode.

import type { Context } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import type { Bindings } from '../env';
import type { AppEnv } from '../app';
import { TEST_MODE_HOST_SUFFIX, TEST_MODE_MIN_KEY_LENGTH, TEST_MODE_SECONDS } from '../policy';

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
  const key = env.TEST_MODE_KEY;
  if (typeof key !== 'string' || key.length < TEST_MODE_MIN_KEY_LENGTH) return false;
  if (env.ENVIRONMENT === 'prod') return false;
  let host: string;
  let portalHost: string;
  try {
    host = new URL(requestUrl).hostname.toLowerCase();
    portalHost = new URL(env.PORTAL_URL).hostname.toLowerCase();
  } catch {
    return false;
  }
  if (host === portalHost) return false;
  return host.endsWith(TEST_MODE_HOST_SUFFIX);
}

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

/** Compare the typed key with the secret without leaking where they differ. */
export async function keyMatches(secret: string, typed: string): Promise<boolean> {
  // Hash both first so the comparison is always the same length.
  const [a, b] = await Promise.all([
    crypto.subtle.digest('SHA-256', enc.encode(secret)),
    crypto.subtle.digest('SHA-256', enc.encode(typed)),
  ]);
  return sameBytes(new Uint8Array(a), new Uint8Array(b));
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
    secure: true,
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
