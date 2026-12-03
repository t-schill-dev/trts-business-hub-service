import { createApp, type Deps } from './app';
import type { Bindings } from './env';
import { runTeamAlerts } from './lib/teamAlerts';
import { loadConfig } from './config';
import { SupabaseRestDirectory } from './lib/directory';
import { SupabaseAuthClient } from './lib/supabaseAuth';
import { createTokenVerifier } from './lib/tokens';
import { SupabaseRestDb } from './lib/db';
import { R2Storage } from './lib/storage';
import { ResendMailer } from './lib/mailer';

// One verifier per Worker instance so the signing keys are cached.
let verifier: ReturnType<typeof createTokenVerifier> | undefined;

function getDeps(env: Bindings): Deps {
  const cfg = loadConfig(env);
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
    ctx.waitUntil(runTeamAlerts(getDeps(env)));
  },
};
