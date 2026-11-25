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
  /**
   * Secret, normally NOT set. Setting it turns on test mode on preview
   * addresses only (sign in without code or authenticator; see
   * src/lib/testMode.ts). Delete it to turn test mode off.
   */
  TEST_MODE_KEY?: string;
  // Public config, set in wrangler.jsonc "vars" and read through src/config.ts.
  PORTAL_URL: string;
  /** Sender of welcome emails, on the domain verified in Resend. */
  MAIL_FROM: string;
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
}
