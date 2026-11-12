// Everything that changes between deployments (addresses, sender, names in
// emails) is read here, from the Worker's variables, and nowhere else.
//
// Where the values live:
// - wrangler.jsonc "vars": the committed config file. Cloudflare applies it on
//   every deploy, so the dashboard never drifts from the repo. Add an
//   "env.uat" block there when UAT gets its own Supabase project (Phase 8).
// - .dev.vars: local development (copy .dev.vars.example).
// - Secrets (SUPABASE_SERVICE_KEY, RESEND_API_KEY) are never in a file:
//   wrangler secret put, or Cloudflare dashboard > Variables and Secrets.
//
// A missing or malformed value fails the request with a clear log line
// instead of sending an email with a wrong link.

import type { Bindings } from './env';

export interface PortalConfig {
  environment: string;
  supabaseUrl: string;
  /** Address of the portal, used in emails. No trailing slash. */
  portalUrl: string;
  /** "Name <address>" on the domain verified in Resend. */
  mailFrom: string;
  /** Public business name: email footer, authenticator app label. */
  brandName: string;
  /** Person clients contact, and their title. */
  ownerName: string;
  ownerTitle: string;
  /** Promised reply time, in business days. */
  replyBusinessDays: number;
}

export class ConfigError extends Error {
  constructor(public readonly variable: string) {
    super(`missing or invalid Worker variable ${variable}`);
    this.name = 'ConfigError';
  }
}

function required(env: Bindings, name: keyof Bindings): string {
  const v = env[name];
  if (typeof v !== 'string' || !v.trim()) throw new ConfigError(name);
  return v.trim();
}

function httpsUrl(env: Bindings, name: keyof Bindings, allowHttp: boolean): string {
  const v = required(env, name);
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    throw new ConfigError(name);
  }
  if (u.protocol !== 'https:' && !(allowHttp && u.protocol === 'http:')) throw new ConfigError(name);
  return v.replace(/\/+$/, '');
}

const cache = new WeakMap<object, PortalConfig>();

export function loadConfig(env: Bindings): PortalConfig {
  const hit = cache.get(env);
  if (hit) return hit;
  const local = env.ENVIRONMENT === 'local';
  const days = Number(required(env, 'REPLY_BUSINESS_DAYS'));
  if (!Number.isInteger(days) || days < 1 || days > 30) throw new ConfigError('REPLY_BUSINESS_DAYS');
  const cfg: PortalConfig = {
    environment: required(env, 'ENVIRONMENT'),
    supabaseUrl: httpsUrl(env, 'SUPABASE_URL', local),
    portalUrl: httpsUrl(env, 'PORTAL_URL', local),
    mailFrom: required(env, 'MAIL_FROM'),
    brandName: required(env, 'BRAND_NAME'),
    ownerName: required(env, 'OWNER_NAME'),
    ownerTitle: required(env, 'OWNER_TITLE'),
    replyBusinessDays: days,
  };
  cache.set(env, cfg);
  return cfg;
}
