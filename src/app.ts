import { Hono } from 'hono';
import type { Bindings, Variables } from './env';
import type { AuthClient } from './lib/supabaseAuth';
import type { Directory } from './lib/directory';
import type { VerifyToken } from './lib/tokens';
import { requireJsonForWrites, requireSession, securityHeaders } from './middleware';
import { authRoutes } from './routes/auth';
import { meRoutes } from './routes/me';
import { adminRoutes } from './routes/admin';

/** Everything the API needs from the outside world, so tests can replace it. */
export interface Deps {
  auth: AuthClient;
  directory: Directory;
  verifyToken: VerifyToken;
  now: () => Date;
}

export type AppEnv = { Bindings: Bindings; Variables: Variables & { deps: Deps } };

export function createApp(getDeps: (env: Bindings) => Deps) {
  const app = new Hono<AppEnv>();

  app.use('*', async (c, next) => {
    c.set('deps', getDeps(c.env));
    await next();
  });
  app.use('*', securityHeaders);
  app.use('/api/*', requireJsonForWrites);

  app.get('/api/health', (c) => c.json({ ok: true }));

  app.route('/api/auth', authRoutes);

  const protectedApi = new Hono<AppEnv>();
  protectedApi.use('*', requireSession);
  protectedApi.route('/me', meRoutes);
  protectedApi.route('/admin', adminRoutes);
  app.route('/api', protectedApi);

  app.notFound((c) => c.json({ error: 'not_found' }, 404));
  app.onError((err, c) => {
    // Log the kind of failure only: no emails, codes, tokens or request bodies.
    console.error('api error:', err instanceof Error ? err.name : 'unknown');
    return c.json({ error: 'server_error' }, 500);
  });

  return app;
}
