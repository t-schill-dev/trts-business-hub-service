import { beforeEach, describe, expect, it } from 'vitest';
import { setup, fakeRateLimit, FakeMailer } from './helpers';
import { freshDatabase, PgDb } from './pgDb';
import type { PGlite } from '@electric-sql/pglite';
import { leadAlertEmail } from '../src/lib/mailer';

const ORIGIN = 'https://site.example.test';
let pg: PGlite;
let ctx: ReturnType<typeof setup>;
let checked: string[];

beforeEach(async () => {
  pg = await freshDatabase();
  ctx = setup({ db: new PgDb(pg), env: { TURNSTILE_SECRET: 'ts-secret', LEAD_ALLOWED_ORIGINS: `${ORIGIN}, https://other.example.test` } });
  checked = [];
  ctx.deps.verifyCaptcha = async (token) => {
    checked.push(token);
    return token === 'good';
  };
});

const lead = (over: Record<string, unknown> = {}) => ({
  name: 'Jordan P.',
  email: 'Jordan@Camp.example',
  organization: 'Camp Example',
  message: 'We need onboarding training.',
  source: 'website_form',
  captchaToken: 'good',
  ...over,
});
const send = (b: unknown, headers: Record<string, string> = { Origin: ORIGIN }) => ctx.post('/api/public/leads', b, headers);
const count = async (t: string) => ((await pg.query(`select count(*)::int as n from portal.${t}`)).rows[0] as any).n;

describe('public lead intake', () => {
  it('creates a lead with a contact, a deal in To contact and a timeline entry', async () => {
    const r = await send(lead());
    expect(r.status).toBe(200);
    expect(r.headers.get('access-control-allow-origin')).toBe(ORIGIN);
    const org = (await pg.query(`select name, lifecycle, source from portal.organizations`)).rows[0] as any;
    expect(org).toEqual({ name: 'Camp Example', lifecycle: 'lead', source: 'website_form' });
    expect(((await pg.query(`select email from portal.crm_contacts`)).rows[0] as any).email).toBe('jordan@camp.example');
    expect(((await pg.query(`select stage, need from portal.crm_deals`)).rows[0] as any)).toEqual({ stage: 'to_contact', need: 'We need onboarding training.' });
    expect(await count('crm_timeline')).toBe(1);
  });

  it('website leads are inbound; a price estimator request starts as Qualified with the proposal due in 3 business days', async () => {
    await send(lead());
    await send(lead({ email: 'sam@school.example', organization: 'School', source: 'price_estimator' }));
    const rows = (await pg.query(
      `select o.source, o.origin, d.stage, d.follow_up_on::text as f, d.next_step
         from portal.crm_deals d join portal.organizations o on o.id = d.organization_id order by o.name`,
    )).rows as any[];
    const due = ((await pg.query(
      `select portal.add_business_days((now() at time zone 'America/New_York')::date, 3)::text as d`,
    )).rows[0] as any).d;
    expect(rows).toEqual([
      { source: 'website_form', origin: 'inbound', stage: 'to_contact', f: null, next_step: null },
      { source: 'price_estimator', origin: 'inbound', stage: 'in_conversation', f: due, next_step: 'Send the proposal' },
    ]);
  });

  it('counts business days Monday to Friday', async () => {
    const d = async (from: string, n: number) =>
      ((await pg.query(`select portal.add_business_days($1::date, $2)::text as d`, [from, n])).rows[0] as any).d;
    expect(await d('2026-11-25', 3)).toBe('2026-11-30'); // Wed + 3 = Mon
    expect(await d('2026-11-27', 1)).toBe('2026-11-30'); // Fri + 1 = Mon
    expect(await d('2026-11-23', 3)).toBe('2026-11-26'); // Mon + 3 = Thu
  });

  it('adds a second message from a known email to that record instead of a new lead', async () => {
    await send(lead());
    await send(lead({ source: 'price_estimator', message: undefined, estimate: '3 modules, 20 minutes each' }));
    expect(await count('organizations')).toBe(1);
    expect(await count('crm_deals')).toBe(1);
    const t = (await pg.query(`select kind, title, body from portal.crm_timeline order by id`)).rows as any[];
    expect(t[1]).toMatchObject({ kind: 'note', title: 'Price estimator request' });
    expect(t[1].body).toContain('3 modules');
  });

  it('refuses an unknown or missing origin before reading anything', async () => {
    expect((await send(lead(), { Origin: 'https://evil.example' })).status).toBe(403);
    expect((await send(lead(), {})).status).toBe(403);
    expect(checked).toEqual([]);
    expect(await count('organizations')).toBe(0);
  });

  it('answers the browser preflight only for allowed origins', async () => {
    const ok = await ctx.call('/api/public/leads', { method: 'OPTIONS', headers: { Origin: ORIGIN } });
    expect(ok.status).toBe(204);
    expect(ok.headers.get('access-control-allow-methods')).toContain('POST');
    const no = await ctx.call('/api/public/leads', { method: 'OPTIONS', headers: { Origin: 'https://evil.example' } });
    expect(no.status).toBe(403);
  });

  it('refuses a failed or missing Turnstile check', async () => {
    expect((await send(lead({ captchaToken: 'bad' }))).status).toBe(400);
    expect((await send(lead({ captchaToken: undefined }))).status).toBe(400);
    expect(await count('organizations')).toBe(0);
  });

  it('pretends success on a filled honeypot and stores nothing', async () => {
    const r = await send(lead({ website: 'http://spam.example' }));
    expect(r.status).toBe(200);
    expect(await count('organizations')).toBe(0);
    expect(checked).toEqual([]);
  });

  it('refuses bad input: missing name, bad email, unknown source, oversize message', async () => {
    for (const bad of [{ name: '' }, { email: 'nope' }, { source: 'other' }, { message: 'x'.repeat(4000) }]) {
      expect((await send(lead(bad))).status).toBe(400);
    }
    expect(await count('organizations')).toBe(0);
  });

  it('answers 503 when Turnstile is not configured', async () => {
    const off = setup({ db: new PgDb(pg), env: { TURNSTILE_SECRET: undefined, LEAD_ALLOWED_ORIGINS: ORIGIN } });
    const r = await off.post('/api/public/leads', lead(), { Origin: ORIGIN });
    expect(r.status).toBe(503);
  });

  it('limits repeated posts per visitor when a limiter is bound', async () => {
    const limited = setup({
      db: new PgDb(pg),
      env: { TURNSTILE_SECRET: 's', LEAD_ALLOWED_ORIGINS: ORIGIN, LEAD_RATE_LIMIT: fakeRateLimit(1) as any },
    });
    limited.deps.verifyCaptcha = async () => true;
    const h = { Origin: ORIGIN, 'cf-connecting-ip': '1.2.3.4' };
    expect((await limited.post('/api/public/leads', lead(), h)).status).toBe(200);
    expect((await limited.post('/api/public/leads', lead(), h)).status).toBe(429);
  });

  it('accepts the portfolio form as its own source', async () => {
    expect((await send(lead({ source: 'portfolio_form' }))).status).toBe(200);
    expect(((await pg.query(`select source from portal.organizations`)).rows[0] as any).source).toBe('portfolio_form');
  });

  it('counts a lead for a known tracked link and ignores unknown link names', async () => {
    await pg.query(`insert into portal.crm_links (slug, label) values ('linkedin-access', 'LinkedIn post: access')`);
    await send(lead({ ref: 'LinkedIn-Access' }));
    await send(lead({ email: 'other@camp.example', organization: 'Other Camp', ref: 'nope' }));
    const rows = (await pg.query(`select name, source from portal.organizations order by name`)).rows as any[];
    expect(rows).toEqual([
      { name: 'Camp Example', source: 'LinkedIn post: access' },
      { name: 'Other Camp', source: 'website_form' },
    ]);
  });

  it('emails the active owner who wrote and from where, never the message', async () => {
    await pg.query(`insert into portal.admins (email, role) values ('owner@biz.example', 'owner'), ('helper@biz.example', 'assistant')`);
    const mailer = ctx.deps.mailer as FakeMailer;
    await send(lead());
    await send(lead({ source: 'price_estimator', estimate: '3 modules' }));
    expect(mailer.leadAlerts.map((a) => [a.to, a.created, a.source])).toEqual([
      ['owner@biz.example', true, 'the website form'],
      ['owner@biz.example', false, 'the price estimator'],
    ]);
    expect(JSON.stringify(mailer.leadAlerts)).not.toContain('onboarding training');
  });

  it('still accepts the message when the alert email fails', async () => {
    await pg.query(`insert into portal.admins (email, role) values ('owner@biz.example', 'owner')`);
    (ctx.deps.mailer as FakeMailer).failFor.add('owner@biz.example');
    expect((await send(lead())).status).toBe(200);
    expect(await count('organizations')).toBe(1);
  });

  it('alert email: names the person and links to their contact record', () => {
    const m = leadAlertEmail(
      { to: 'o@x', created: true, name: 'Jordan P.', organization: 'Camp Example', source: 'the website form', organizationId: 'org-1', idempotencyKey: 'k' },
      { portalUrl: 'https://portal.example/', brandName: 'Brand', ownerName: 'O', ownerTitle: 'T', contactEmail: 'c@x' },
    );
    expect(m.subject).toBe('New lead from your website: Jordan P.');
    expect(m.text).toContain('Jordan P. (Camp Example) sent a message through the website form.');
    expect(m.html).toContain('https://portal.example/admin/contacts/org-1');
  });
});
