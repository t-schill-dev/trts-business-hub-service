import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { ConfigError, loadConfig } from '../src/config';
// @ts-expect-error plain JS helper shared with the keep-awake workflow
import { parseJsonc, wranglerVars } from '../scripts/wrangler-var.mjs';
import { testEnv } from './helpers';

describe('config', () => {
  it('reads and tidies the Worker variables', () => {
    const cfg = loadConfig({ ...testEnv, PORTAL_URL: 'https://portal.example.test/' });
    expect(cfg.portalUrl).toBe('https://portal.example.test');
    expect(cfg.replyBusinessDays).toBe(2);
  });

  it('refuses a missing value, naming the variable', () => {
    expect(() => loadConfig({ ...testEnv, OWNER_NAME: ' ' })).toThrow(new ConfigError('OWNER_NAME'));
  });

  it('refuses a non-https portal address outside local development', () => {
    expect(() => loadConfig({ ...testEnv, ENVIRONMENT: 'production', PORTAL_URL: 'http://portal.example.test' })).toThrow(ConfigError);
    expect(loadConfig({ ...testEnv, PORTAL_URL: 'http://localhost:5173' }).portalUrl).toBe('http://localhost:5173');
  });

  it('refuses a reply time that is not a whole number of days', () => {
    expect(() => loadConfig({ ...testEnv, REPLY_BUSINESS_DAYS: 'three' })).toThrow(ConfigError);
  });

  it('wrangler.jsonc sets every variable the service needs', () => {
    const vars = wranglerVars(new URL('../wrangler.jsonc', import.meta.url));
    const cfg = loadConfig({ ...vars, SUPABASE_SERVICE_KEY: 'x' });
    expect(cfg.environment).toBe('production');
    expect(cfg.portalUrl.startsWith('https://')).toBe(true);
  });

  it('previews repeat every variable (Cloudflare does not copy them); only ENVIRONMENT differs', () => {
    const cfg = parseJsonc(readFileSync(new URL('../wrangler.jsonc', import.meta.url), 'utf8'));
    const { ENVIRONMENT: prodEnv, ...prod } = cfg.vars;
    const { ENVIRONMENT: previewEnv, ...preview } = cfg.previews.vars;
    expect(prodEnv).toBe('production');
    expect(previewEnv).toBe('preview');
    expect(preview).toEqual(prod);
  });

  it('parses comments without breaking // inside strings', () => {
    expect(parseJsonc('{ // c\n "a": "https://x/y", /* b */ "b": [1,], }')).toEqual({ a: 'https://x/y', b: [1] });
  });

  it('keeps addresses and business names out of src/ (they belong in wrangler.jsonc)', () => {
    const files: string[] = [];
    const walk = (d: string) => {
      for (const f of readdirSync(d)) {
        const p = join(d, f);
        if (statSync(p).isDirectory()) walk(p);
        else if (p.endsWith('.ts')) files.push(p);
      }
    };
    walk(new URL('../src', import.meta.url).pathname);
    const banned = [/traumaresponsive/i, /Trauma Responsive/, /Saige/, /\.supabase\.co/, /evgtmsofjqlvulljppcl/];
    for (const f of files) {
      const src = readFileSync(f, 'utf8');
      for (const b of banned) expect(`${f}: ${b.test(src)}`).toBe(`${f}: false`);
    }
  });
});
