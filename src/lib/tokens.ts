import { createRemoteJWKSet, jwtVerify } from 'jose';
import type { Session } from '../env';

export type VerifyToken = (token: string) => Promise<Session | null>;

/** Checks a Supabase access token against the project's public signing keys. */
export function createTokenVerifier(supabaseUrl: string): VerifyToken {
  const jwks = createRemoteJWKSet(new URL(`${supabaseUrl}/auth/v1/.well-known/jwks.json`));
  return async (token) => {
    try {
      const { payload } = await jwtVerify(token, jwks, {
        issuer: `${supabaseUrl}/auth/v1`,
        audience: 'authenticated',
      });
      if (typeof payload.sub !== 'string') return null;
      return {
        authUserId: payload.sub,
        email: String(payload.email ?? '').toLowerCase(),
        aal: payload.aal === 'aal2' ? 'aal2' : 'aal1',
      };
    } catch {
      return null;
    }
  };
}
