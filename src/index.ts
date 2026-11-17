import { createApp } from './app';
import { loadConfig } from './config';
import { SupabaseRestDirectory } from './lib/directory';
import { SupabaseAuthClient } from './lib/supabaseAuth';
import { createTokenVerifier } from './lib/tokens';
import { SupabaseRestDb } from './lib/db';
import { ResendMailer } from './lib/mailer';

// One verifier per Worker instance so the signing keys are cached.
let verifier: ReturnType<typeof createTokenVerifier> | undefined;

const app = createApp((env) => {
  const cfg = loadConfig(env);
  verifier ??= createTokenVerifier(cfg.supabaseUrl);
  return {
    auth: new SupabaseAuthClient(cfg.supabaseUrl, env.SUPABASE_ANON_KEY, env.SUPABASE_SERVICE_KEY, cfg.brandName),
    directory: new SupabaseRestDirectory(cfg.supabaseUrl, env.SUPABASE_SERVICE_KEY),
    db: new SupabaseRestDb(cfg.supabaseUrl, env.SUPABASE_SERVICE_KEY),
    mailer: env.RESEND_API_KEY ? new ResendMailer(env.RESEND_API_KEY, cfg.mailFrom, cfg) : null,
    verifyToken: verifier,
    now: () => new Date(),
    site: cfg,
  };
});

export default app;
