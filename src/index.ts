import { createApp, type Deps } from './app';
import type { Bindings } from './env';
import { runTeamAlerts } from './lib/teamAlerts';
import { loadConfig } from './config';
import { SupabaseRestDirectory } from './lib/directory';
import { SupabaseAuthClient } from './lib/supabaseAuth';
import { createTokenVerifier } from './lib/tokens';
import { SupabaseRestDb } from './lib/db';
import { R2Storage } from './lib/storage';
import { runNotificationEmails, runReminders } from './lib/notifications';
import { runAutomations } from './lib/automations';
import { runFileExpiry } from './lib/fileExpiry';
import { ResendMailer } from './lib/mailer';
import { runKeepAwake } from './lib/keepAwake';

// One verifier per Worker instance so the signing keys are cached.
let verifier: ReturnType<typeof createTokenVerifier> | undefined;

/** Names (never values) of the storage settings that are not set, for the logs. */
function missingStorageSettings(env: Bindings): string[] {
  const wanted = ['R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'R2_ACCOUNT_ID', 'R2_FILES_BUCKET'] as const;
  return wanted.filter((k) => !env[k]);
}

function getDeps(env: Bindings): Deps {
  const cfg = loadConfig(env);
  const missing = missingStorageSettings(env);
  if (missing.length && env.ENVIRONMENT !== 'local') console.warn(`File storage is off: missing ${missing.join(', ')} (environment ${env.ENVIRONMENT})`);
  verifier ??= createTokenVerifier(cfg.supabaseUrl);
  return {
    auth: new SupabaseAuthClient(cfg.supabaseUrl, env.SUPABASE_ANON_KEY, env.SUPABASE_SERVICE_KEY, cfg.brandName),
    directory: new SupabaseRestDirectory(cfg.supabaseUrl, env.SUPABASE_SERVICE_KEY),
    db: new SupabaseRestDb(cfg.supabaseUrl, env.SUPABASE_SERVICE_KEY),
    mailer: env.RESEND_API_KEY ? new ResendMailer(env.RESEND_API_KEY, cfg.mailFrom, cfg) : null,
    verifyToken: verifier,
    storage:
      env.R2_ACCESS_KEY_ID && env.R2_SECRET_ACCESS_KEY && env.R2_ACCOUNT_ID && env.R2_FILES_BUCKET
        ? new R2Storage({
            accountId: env.R2_ACCOUNT_ID,
            bucket: env.R2_FILES_BUCKET,
            accessKeyId: env.R2_ACCESS_KEY_ID,
            secretAccessKey: env.R2_SECRET_ACCESS_KEY,
          })
        : null,
    now: () => new Date(),
    site: cfg,
  };
}

const app = createApp(getDeps);

export default {
  fetch: app.fetch,
  // Every few minutes: email staff about team messages left unread (wrangler.jsonc "triggers").
  scheduled(_event: ScheduledController, env: Bindings, ctx: ExecutionContext) {
    const deps = getDeps(env);
    ctx.waitUntil(runTeamAlerts(deps));
    ctx.waitUntil(runFileExpiry(deps));
    ctx.waitUntil(runNotificationEmails(deps));
    ctx.waitUntil(runReminders(deps));
    ctx.waitUntil(runAutomations(deps));
    // Once a day: one small request so the Free Supabase project is not paused.
    ctx.waitUntil(runKeepAwake(env, new Date()));
  },
};
