// Product rules from the portal plan, in one place so a change is one edit
// with its reason next to it. These are the same in every environment, so
// they are code, not Worker variables. The database repeats some of them as
// constraints (see supabase/migrations). Limits on request size live in the
// shared contract (src/contract) because the web app needs them too.

export { MAX_CONTACTS, MAX_STEPS } from './contract';

/** Max sign-in code requests per person per day (plan R5). */
export const DAILY_CODE_CAP = 10;

/** Sliding idle sign-out: every API call renews it (plan R9, section 12.5). */
export const IDLE_SECONDS = 30 * 60;

/** Wait between two invitations to the same person (stops accidental double sends). */
export const RESEND_WAIT_MS = 60_000;
