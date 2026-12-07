/**
 * Keeps the Free Supabase project from pausing (it pauses after 7 days without
 * requests). The Worker's 5-minute schedule calls this; it sends one small
 * request a day, in the first 5 minutes of 09:00 UTC. It reads no data.
 *
 * The request asks for a table the public key may not read. The database answers
 * with a permission error (code 42501) or an empty list, and either proves the
 * request reached it. Anything else is logged as an error so Cloudflare's logs show it.
 */
export interface KeepAwakeEnv {
  SUPABASE_URL: string;
  SUPABASE_ANON_KEY: string;
}

/** True during the one 5-minute tick of the day that should send the request. */
export function isKeepAwakeTime(now: Date): boolean {
  return now.getUTCHours() === 9 && now.getUTCMinutes() < 5;
}

/** Returns true when the database answered; false when it did not or it was not time. */
export async function runKeepAwake(
  env: KeepAwakeEnv,
  now: Date,
  fetchFn: typeof fetch = fetch,
): Promise<boolean> {
  if (!isKeepAwakeTime(now)) return false;
  try {
    const res = await fetchFn(`${env.SUPABASE_URL.replace(/\/+$/, '')}/rest/v1/people?select=id&limit=1`, {
      headers: { apikey: env.SUPABASE_ANON_KEY, 'Accept-Profile': 'portal' },
      signal: AbortSignal.timeout(30_000),
    });
    const body = (await res.text()).slice(0, 200);
    if (res.status === 200 || body.includes('42501')) {
      console.log(`Keep-awake: the database answered (status ${res.status}).`);
      return true;
    }
    console.error(`Keep-awake: the database did not answer as expected (status ${res.status}). It may be paused: open Supabase and click Restore project.`);
    return false;
  } catch (err) {
    console.error('Keep-awake: the request failed.', err instanceof Error ? err.message : err);
    return false;
  }
}
