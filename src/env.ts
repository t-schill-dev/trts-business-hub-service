export interface Bindings {
  /** local | dev | uat | prod (see src/config.ts). */
  ENVIRONMENT: string;
  SUPABASE_URL: string;
  SUPABASE_ANON_KEY: string;
  SUPABASE_SERVICE_KEY: string;
  /** Secret. Resend API key for welcome emails; invitations are refused without it. */
  RESEND_API_KEY?: string;
  /**
   * Secret. Shared secret Documenso sends in the X-Documenso-Secret header of
   * each webhook call (set it in Documenso's webhook settings too). Without it
   * the webhook refuses every call.
   */
  DOCUMENSO_WEBHOOK_SECRET?: string;
  /**
   * Secret. Cal.com signs each webhook body with this (HMAC SHA-256, sent in
   * the x-cal-signature-256 header). Without it the Cal.com webhook refuses every call.
   */
  CALCOM_WEBHOOK_SECRET?: string;
  /** Secret. Cloudflare Turnstile secret key; the public lead route refuses without it. */
  TURNSTILE_SECRET?: string;
  /** Secret. Website origins allowed to post leads, comma separated (no paths). */
  LEAD_ALLOWED_ORIGINS?: string;
  /** Optional Cloudflare rate limiter for the lead route, per visitor address. */
  LEAD_RATE_LIMIT?: RateLimit;
  /**
   * "on" turns on test mode, only together with ENVIRONMENT=local on
   * localhost (set both in .dev.vars on your computer; see src/lib/testMode.ts).
   */
  TEST_MODE?: string;
  /** Secrets. R2 access key pair for the files bucket (S3 address); the file routes answer 503 without them. */
  R2_ACCESS_KEY_ID?: string;
  R2_SECRET_ACCESS_KEY?: string;
  // Public config, set in wrangler.jsonc "vars" and read through src/config.ts.
  PORTAL_URL: string;
  /** Address staff use (hub.), in staff emails and for the address check. */
  HUB_URL: string;
  /** Public key of the Cloudflare Turnstile widget on the sign-in screen (one widget per environment). */
  TURNSTILE_SIGNIN_SITE_KEY: string;
  /** Secret. The sign-in widget's secret key; uat and prod refuse a code request without a passing check. */
  TURNSTILE_SIGNIN_SECRET?: string;
  /** Sender of welcome emails, on the domain verified in Resend. */
  MAIL_FROM: string;
  /** Cloudflare account that owns the R2 buckets, and the private bucket for client files. */
  R2_ACCOUNT_ID: string;
  R2_FILES_BUCKET: string;
  /**
   * Cloudflare rate limiter for sign-in requests, per visitor address
   * (wrangler.jsonc "ratelimits"). Missing in local tests: then no limit.
   */
  AUTH_RATE_LIMIT?: RateLimit;
}

import type { AdminRecord, PersonRecord } from './lib/directory';

export type Role = 'client' | 'admin';

export interface Session {
  authUserId: string;
  email: string;
  aal: 'aal1' | 'aal2';
}

export interface Variables {
  session: Session;
  accessToken: string;
  person: PersonRecord | null;
  admin: AdminRecord | null;
  /** True when this request is signed in through test mode. */
  testMode?: boolean;
  /** Admin signed in with the emailed code only, on a browser that passed the authenticator within the last 24 hours. */
  trusted?: boolean;
}
