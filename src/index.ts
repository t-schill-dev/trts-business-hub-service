import { createApp } from './app';
import { SupabaseRestDirectory } from './lib/directory';
import { SupabaseAuthClient } from './lib/supabaseAuth';
import { createTokenVerifier } from './lib/tokens';
import { SupabaseRestDb } from './lib/db';
import { ResendMailer } from './lib/mailer';

// One verifier per Worker instance so the signing keys are cached.
let verifier: ReturnType<typeof createTokenVerifier> | undefined;

const app = createApp((env) => {
  verifier ??= createTokenVerifier(env.SUPABASE_URL);
  return {
    auth: new SupabaseAuthClient(env.SUPABASE_URL, env.SUPABASE_ANON_KEY, env.SUPABASE_SERVICE_KEY),
    directory: new SupabaseRestDirectory(env.SUPABASE_URL, env.SUPABASE_SERVICE_KEY),
    db: new SupabaseRestDb(env.SUPABASE_URL, env.SUPABASE_SERVICE_KEY),
    mailer: env.RESEND_API_KEY
      ? new ResendMailer(
          env.RESEND_API_KEY,
          env.MAIL_FROM ?? 'Trauma Responsive Training Solutions <noreply@mail.traumaresponsive-trainingsolutions.com>',
        )
      : null,
    verifyToken: verifier,
    now: () => new Date(),
  };
});

export default app;
