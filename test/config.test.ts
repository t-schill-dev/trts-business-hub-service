import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { checkSite, ConfigError, ENVIRONMENTS, loadConfig } from '../src/config';
import siteFile from '../config/site.json';
// @ts-expect-error plain JS helper shared with the keep-awake workflow
import { parseJsonc, wranglerConfig, wranglerVars } from '../scripts/wrangler-var.mjs';
import { testEnv, testSite } from './helpers';
import { AUTH_REQUESTS_PER_MINUTE, LEADS_PER_MINUTE } from '../src/policy';

const wrangler = new URL('../wrangler.jsonc', import.meta.url);
const ENV_VARS = ['ENVIRONMENT', 'SUPABASE_URL', 'SUPABASE_ANON_KEY', 'PORTAL_URL', 'HUB_URL', 'TURNSTILE_SIGNIN_SITE_KEY', 'MAIL_FROM', 'R2_ACCOUNT_ID', 'R2_FILES_BUCKET'];

describe('config', () => {
  it('reads and tidies the Worker variables and site details', () => {
    const cfg = loadConfig({ ...testEnv, PORTAL_URL: 'https://portal.example.test/' }, testSite);
    expect(cfg.portalUrl).toBe('https://portal.example.test');
    expect(cfg.hubUrl).toBe('https://hub.example.test');
    expect(cfg.contactEmail).toBe('hello@studio.example');
    expect(cfg.environment).toBe('local');
  });

  it('knows exactly four environments: local, dev, uat, prod', () => {
    expect(ENVIRONMENTS).toEqual(['local', 'dev', 'uat', 'prod']);
    expect(() => loadConfig({ ...testEnv, ENVIRONMENT: 'production' }, testSite)).toThrow(new ConfigError('ENVIRONMENT'));
  });

  it('refuses a missing value, naming it', () => {
    expect(() => loadConfig({ ...testEnv, MAIL_FROM: ' ' }, testSite)).toThrow(new ConfigError('MAIL_FROM'));
    expect(() => loadConfig(testEnv, { ...testSite, ownerName: '' })).toThrow(new ConfigError('site.json ownerName'));
    expect(() => loadConfig(testEnv, { ...testSite, contactEmail: 'not an email' })).toThrow(new ConfigError('site.json contactEmail'));
  });

  it('allows http addresses only on local', () => {
    expect(() => loadConfig({ ...testEnv, ENVIRONMENT: 'uat', PORTAL_URL: 'http://portal.example.test' }, testSite)).toThrow(ConfigError);
    expect(loadConfig({ ...testEnv, PORTAL_URL: 'http://localhost:5173' }, testSite).portalUrl).toBe('http://localhost:5173');
  });

  it.each([
    ['dev', 'top level'],
    ['uat', 'env.uat'],
    ['prod', 'env.prod'],
  ])('wrangler.jsonc: the %s block (%s) sets every variable, and names itself', (name) => {
    const vars = wranglerVars(name, wrangler);
    expect(Object.keys(vars).sort()).toEqual([...ENV_VARS].sort());
    const cfg = loadConfig({ ...vars, SUPABASE_SERVICE_KEY: 'x' });
    expect(cfg.environment).toBe(name);
    expect(cfg.portalUrl.startsWith('https://')).toBe(true);
    expect(cfg.hubUrl).toMatch(/^https:\/\/hub(-qa)?\./);
    expect(cfg.portalUrl).toMatch(/^https:\/\/portal(-qa)?\./);
  });

  it('wrangler.jsonc: previews are dev, and uat and prod each deploy their own Worker', () => {
    const cfg = wranglerConfig(wrangler);
    expect(Object.keys(cfg.previews.vars).sort()).toEqual([...ENV_VARS].sort());
    expect(cfg.previews.vars.ENVIRONMENT).toBe('dev');
    expect(Object.keys(cfg.env).sort()).toEqual(['prod', 'uat']);
    expect(cfg.env.uat.name).toBe(`${cfg.name}-uat`);
    expect(cfg.env.prod.name).toBe(`${cfg.name}-prod`);
  });

  it('parses comments without breaking // inside strings', () => {
    expect(parseJsonc('{ // c\n "a": "https://x/y", /* b */ "b": [1,], }')).toEqual({ a: 'https://x/y', b: [1] });
  });

  it('wrangler.jsonc: every block has the sign-in and lead rate limiters, at the policy numbers', () => {
    const cfg = wranglerConfig(wrangler);
    for (const block of [cfg, cfg.previews, cfg.env.uat, cfg.env.prod]) {
      expect(block.ratelimits).toEqual([
        { name: 'AUTH_RATE_LIMIT', namespace_id: '1001', simple: { limit: AUTH_REQUESTS_PER_MINUTE, period: 60 } },
        { name: 'LEAD_RATE_LIMIT', namespace_id: '1002', simple: { limit: LEADS_PER_MINUTE, period: 60 } },
      ]);
    }
  });
});
