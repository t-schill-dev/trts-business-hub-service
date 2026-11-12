export interface Bindings {
  ENVIRONMENT: string; // "local" | "preview" | "production"
  SUPABASE_URL: string;
  SUPABASE_ANON_KEY: string;
  SUPABASE_SERVICE_KEY: string;
  /** Secret. Resend API key for welcome emails; invitations are refused without it. */
  RESEND_API_KEY?: string;
  // Public config, set in wrangler.jsonc "vars" and read through src/config.ts.
  PORTAL_URL: string;
  /** Sender of welcome emails, on the domain verified in Resend. */
  MAIL_FROM: string;
  BRAND_NAME: string;
  OWNER_NAME: string;
  OWNER_TITLE: string;
  /** Whole number, as text (Worker vars are strings). */
  REPLY_BUSINESS_DAYS: string;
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
}
