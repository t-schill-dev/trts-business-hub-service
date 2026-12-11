// Product rules from the portal plan, in one place so a change is one edit
// with its reason next to it. These are the same in every environment, so
// they are code, not Worker variables. The database repeats some of them as
// constraints (see supabase/migrations). Limits on request size live in the
// shared contract (src/contract) because the web app needs them too.

export { MAX_CONTACTS, MAX_STEPS } from './contract';

/** Max sign-in code requests per person per day (plan R5). */
export const DAILY_CODE_CAP = 10;

/**
 * Wrong sign-in codes allowed per account since its last code request. After that the code is refused, even a
 * correct one, until a new code is requested. Counted per account (not per visitor address), so many addresses
 * cannot add up their guesses: at most 5 guesses per code and 10 codes a day, 50 guesses a day in 1,000,000.
 */
export const MAX_WRONG_CODES = 5;

/** Sliding idle sign-out: every API call renews it (plan R9, section 12.5). */
export const IDLE_SECONDS = 30 * 60;

/** How long a browser stays trusted after a correct authenticator code (src/lib/trustedDevice.ts): once a day (owner, 2026-12-07). */
export const TRUSTED_DEVICE_SECONDS = 24 * 60 * 60;

/** Test mode (src/lib/testMode.ts): only on these addresses, and a test session lasts this long. */
export const TEST_MODE_HOSTS = ['localhost', '127.0.0.1'] as const;
export const TEST_MODE_SECONDS = 8 * 60 * 60;

/** Wait between two invitations to the same person (stops accidental double sends). */
export const RESEND_WAIT_MS = 60_000;

/**
 * Sign-in requests (ask for a code, check a code) allowed per visitor address
 * per minute, across all emails. Stops one machine guessing codes or spraying
 * addresses. The number lives in wrangler.jsonc "ratelimits" (Cloudflare reads
 * it there); this copy is what the config test checks it against.
 */
export const AUTH_REQUESTS_PER_MINUTE = 10;

/**
 * Website messages (POST /api/public/leads) per visitor address per minute.
 * Like the sign-in limit, the number lives in wrangler.jsonc "ratelimits"
 * (LEAD_RATE_LIMIT); this copy is what the config test checks it against.
 */
export const LEADS_PER_MINUTE = 5;

/**
 * Free signing allowances per month (addendum "Backup signing provider",
 * November 13, 2026): PandaDoc Free sends 5 documents a month, Documenso's
 * free hosted plan another 5. The portal suggests PandaDoc until its 5 are
 * used, then Documenso. Listed in the order they are suggested.
 */
export const SIGNING_LIMITS = [
  { provider: 'pandadoc', limit: 5 },
  { provider: 'documenso', limit: 5 },
] as const;
