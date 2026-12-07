import { describe, expect, it, vi } from 'vitest';
import { isKeepAwakeTime, runKeepAwake } from '../src/lib/keepAwake';

const env = { SUPABASE_URL: 'https://db.example.test/', SUPABASE_ANON_KEY: 'public-key' };
const at = (iso: string) => new Date(iso);

describe('keep awake', () => {
  it('only acts in the first 5 minutes of 09:00 UTC', () => {
    expect(isKeepAwakeTime(at('2026-12-07T09:00:00Z'))).toBe(true);
    expect(isKeepAwakeTime(at('2026-12-07T09:04:59Z'))).toBe(true);
    expect(isKeepAwakeTime(at('2026-12-07T09:05:00Z'))).toBe(false);
    expect(isKeepAwakeTime(at('2026-12-07T10:00:00Z'))).toBe(false);
  });

  it('sends no request at other times', async () => {
    const f = vi.fn();
    expect(await runKeepAwake(env, at('2026-12-07T12:00:00Z'), f as unknown as typeof fetch)).toBe(false);
    expect(f).not.toHaveBeenCalled();
  });

  it('counts a permission error or an empty list as an answer', async () => {
    const perm = vi.fn().mockResolvedValue(new Response('{"code":"42501"}', { status: 403 }));
    expect(await runKeepAwake(env, at('2026-12-07T09:01:00Z'), perm as unknown as typeof fetch)).toBe(true);
    const [url, init] = perm.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://db.example.test/rest/v1/people?select=id&limit=1');
    expect(init.headers).toEqual({ apikey: 'public-key', 'Accept-Profile': 'portal' });
    const ok = vi.fn().mockResolvedValue(new Response('[]', { status: 200 }));
    expect(await runKeepAwake(env, at('2026-12-07T09:01:00Z'), ok as unknown as typeof fetch)).toBe(true);
  });

  it('reports a paused database or a failed request without throwing', async () => {
    const down = vi.fn().mockResolvedValue(new Response('paused', { status: 503 }));
    expect(await runKeepAwake(env, at('2026-12-07T09:01:00Z'), down as unknown as typeof fetch)).toBe(false);
    const boom = vi.fn().mockRejectedValue(new Error('network'));
    expect(await runKeepAwake(env, at('2026-12-07T09:01:00Z'), boom as unknown as typeof fetch)).toBe(false);
  });
});
