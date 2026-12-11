// The Turnstile check on the sign-in screen, before an emailed code is sent (see routes/auth.ts, request-code).
// It stops bots from asking for codes in bulk; guessing a code is stopped by the per-account lockout instead.
//
//   local  no check (your own computer)
//   dev    previews: checked only when a secret is set, so a preview works without one
//   uat    always checked: no secret or no passing token means no code
//   prod   same as uat
import type { Context } from 'hono';
import type { AppEnv } from '../app';
import { verifyTurnstile } from '../routes/leads';

export async function signInCaptchaPasses(c: Context<AppEnv>, token: string | undefined): Promise<boolean> {
  const environment = c.env.ENVIRONMENT;
  if (environment === 'local') return true;
  const secret = c.env.TURNSTILE_SIGNIN_SECRET;
  if (!secret) {
    if (environment === 'dev') return true;
    console.error('sign-in refused: TURNSTILE_SIGNIN_SECRET is not set');
    return false;
  }
  if (!token) return false;
  const verify = c.get('deps').verifyCaptcha ?? verifyTurnstile;
  try {
    return await verify(token, c.req.header('cf-connecting-ip') ?? null, secret);
  } catch {
    return false; // the check could not run: no code, never a free pass
  }
}
