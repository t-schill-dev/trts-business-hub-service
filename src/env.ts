export interface Bindings {
  ENVIRONMENT: string; // "local" | "uat" | "production"
  SUPABASE_URL: string;
  SUPABASE_ANON_KEY: string;
  SUPABASE_SERVICE_KEY: string;
  /** Secret. Resend API key for welcome emails; invitations are refused without it. */
  RESEND_API_KEY?: string;
  /** Sender of welcome emails, on the domain verified in Resend. */
  MAIL_FROM?: string;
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
