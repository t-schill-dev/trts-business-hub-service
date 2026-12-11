// All admin reads and writes are Postgres functions in the "portal" schema
// (migration 0003). Each takes one jsonb argument "p" and returns jsonb, so the
// API calls them the same way in production (Supabase REST, service key) and
// in tests (a real Postgres in memory).

export interface Db {
  rpc<T = unknown>(fn: string, args: Record<string, unknown>): Promise<T>;
}

/**
 * A refusal from the database that the API turns into a clear answer, such as
 * "email_in_use" or "people_limit". Never carries emails or other values.
 */
export class DbError extends Error {
  constructor(public readonly reason: string) {
    super(`db refused: ${reason}`);
    this.name = 'DbError';
  }
}

const FN = /^[a-z_]{1,63}$/;

/** Turn a Postgres error message into a known reason, or null if unexpected. */
export function reasonFrom(message: string, code?: string): string | null {
  const tagged = /portal:([a-z_]+)/.exec(message);
  if (tagged) return tagged[1]!;
  if (/people limit reached/.test(message)) return 'people_limit';
  if (/below the \d+ active people/.test(message)) return 'limit_below_active';
  if (code === '23505' && /people_email_key/.test(message)) return 'email_in_use';
  if (code === '23514' || code === '22P02' || code === '23502') return 'invalid_input';
  return null;
}

export class SupabaseRestDb implements Db {
  constructor(
    private readonly url: string,
    private readonly serviceKey: string,
  ) {}

  async rpc<T>(fn: string, args: Record<string, unknown>): Promise<T> {
    if (!FN.test(fn)) throw new Error('bad function name');
    const res = await fetch(`${this.url}/rest/v1/rpc/${fn}`, {
      method: 'POST',
      headers: {
        apikey: this.serviceKey,
        Authorization: `Bearer ${this.serviceKey}`,
        'Content-Type': 'application/json',
        'Content-Profile': 'portal',
        'Accept-Profile': 'portal',
      },
      body: JSON.stringify({ p: args }),
    });
    const text = await res.text();
    if (!res.ok) {
      let message = '';
      let code: string | undefined;
      try {
        const j = JSON.parse(text) as { message?: string; code?: string };
        message = j.message ?? '';
        code = j.code;
      } catch {
        /* not JSON */
      }
      const reason = reasonFrom(message, code);
      if (reason) throw new DbError(reason);
      // Status, function and the database's error code only (for example 22007 or 23502):
      // never request bodies, messages that may quote data, emails or keys.
      const codeText = code && /^[A-Z0-9]{5,8}$/i.test(code) ? ` (code ${code})` : '';
      throw new Error(`db call failed: ${fn} -> ${res.status}${codeText}`);
    }
    return (text ? JSON.parse(text) : null) as T;
  }
}
