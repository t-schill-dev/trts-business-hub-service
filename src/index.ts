import { createApp } from './app';
import { SupabaseRestDirectory } from './lib/directory';
import { SupabaseAuthClient } from './lib/supabaseAuth';
import { createTokenVerifier } from './lib/tokens';

// One verifier per Worker instance so the signing keys are cached.
let verifier: ReturnType<typeof createTokenVerifier> | undefined;

const app = createApp((env) => {
  verifier ??= createTokenVerifier(env.SUPABASE_URL);
  return {
    auth: new SupabaseAuthClient(env.SUPABASE_URL, env.SUPABASE_ANON_KEY, env.SUPABASE_SERVICE_KEY),
    directory: new SupabaseRestDirectory(env.SUPABASE_URL, env.SUPABASE_SERVICE_KEY),
    verifyToken: verifier,
    now: () => new Date(),
  };
});

export default app;
