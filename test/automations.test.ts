import { PGlite } from '@electric-sql/pglite';
import { beforeEach, describe, expect, it } from 'vitest';
import { evaluateRule, fillTemplate, firstNameOf, planRuns, type EventFacts, type RuleFacts } from '../src/lib/automationRules';
import { runAutomations } from '../src/lib/automations';
import { automationEmail, AUTOMATION_OPT_OUT } from '../src/lib/mailer';
import { DbError } from '../src/lib/db';
import { FakeMailer, setup } from './helpers';
import { freshDatabase, PgDb } from './pgDb';

// Automations (migration 0059): the pure rule check, then the whole flow on the real migrations in an in-memory Postgres.
const OWNER = '00000000-0000-4000-8000-000000000001';
const ASSISTANT = '00000000-0000-4000-8000-000000000002';
const owner = 'owner@trts.example';
const assistant = 'assistant@trts.example';
const as = (email: string, aal = 'aal2') => ({ Cookie: `trts_session=tok:user-${email}:${aal}` });
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** The nearest Tuesday at 10:00 US Eastern that is at least 12 hours from now (so every event time the database stamps with now() is earlier). It must also be under 7 days away: the runner drops queued work older than 7 days, and the database stamps real time. */
function tuesday10(): Date {
  for (let i = 0; i < 8; i++) {
    const d = new Date(Date.now() + i * DAY);
    const ymd = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(d);
    for (const hourUtc of [14, 15]) {
      const t = new Date(`${ymd}T${hourUtc}:00:00Z`);
      const parts = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', weekday: 'short', hour: 'numeric', hourCycle: 'h23' }).formatToParts(t);
      const wd = parts.find((x) => x.type === 'weekday')!.value;
      const hr = parts.find((x) => x.type === 'hour')!.value;
      if (wd === 'Tue' && hr === '10' && t.getTime() - Date.now() >= 12 * HOUR) return t;
    }
  }
  throw new Error('no Tuesday found');
}
const TUE = tuesday10();
const at = (ms: number) => new Date(TUE.getTime() + ms);

const rule = (over: Partial<RuleFacts> = {}): RuleFacts => ({
  id: 'r1', trigger: 'proposal_sent', triggerStage: null, waitDays: 5, condLifecycle: null, condStage: null, condSource: null, condTag: null, action: 'send_email', ...over,
});
const event = (over: Partial<EventFacts> = {}, contact: Partial<EventFacts['contact']> = {}): EventFacts => ({
  seq: 1, kind: 'proposal_sent', organizationId: 'o1', detail: {}, occurredAt: '2026-12-01T15:00:00.000Z',
  contact: { lifecycle: 'lead', stage: 'proposal_sent', source: 'website_form', tags: ['Health'], blockedReason: null, ...contact }, ...over,
});

describe('evaluateRule (pure)', () => {
  it('fires when the trigger matches, at the event time plus the wait', () => {
    expect(evaluateRule(rule(), event())).toEqual({ fire: true, fireAt: '2026-12-06T15:00:00.000Z' });
    expect(evaluateRule(rule({ waitDays: 0 }), event())).toEqual({ fire: true, fireAt: '2026-12-01T15:00:00.000Z' });
  });
  it('ignores an event of another kind, quietly', () => {
    expect(evaluateRule(rule({ trigger: 'project_closed' }), event())).toEqual({ fire: false, reason: 'other_trigger', log: false });
  });
  it('a stage rule fires only for its stage', () => {
    const r = rule({ trigger: 'lead_stage', triggerStage: 'contacted', waitDays: 0 });
    expect(evaluateRule(r, event({ kind: 'lead_stage', detail: { stage: 'contacted' } })).fire).toBe(true);
    expect(evaluateRule(r, event({ kind: 'lead_stage', detail: { stage: 'lost' } })).fire).toBe(false);
  });
  it('for a booked call the wait counts from the call itself', () => {
    const r = rule({ trigger: 'call_booked', waitDays: 1 });
    expect(evaluateRule(r, event({ kind: 'call_booked', detail: { startsAt: '2026-12-10T15:00:00.000Z' } }))).toEqual({ fire: true, fireAt: '2026-12-11T15:00:00.000Z' });
  });
  it('conditions: lifecycle, stage, source and tag all have to match (case does not matter)', () => {
    expect(evaluateRule(rule({ condLifecycle: 'client' }), event()).fire).toBe(false);
    expect(evaluateRule(rule({ condLifecycle: 'lead' }), event()).fire).toBe(true);
    expect(evaluateRule(rule({ condStage: 'won' }), event()).fire).toBe(false);
    expect(evaluateRule(rule({ condStage: 'proposal_sent' }), event()).fire).toBe(true);
    expect(evaluateRule(rule({ condSource: 'Website_Form' }), event()).fire).toBe(true);
    expect(evaluateRule(rule({ condSource: 'referral' }), event()).fire).toBe(false);
    expect(evaluateRule(rule({ condTag: 'health' }), event()).fire).toBe(true);
    expect(evaluateRule(rule({ condTag: 'Partner' }), event()).fire).toBe(false);
    expect(evaluateRule(rule({ condLifecycle: 'lead', condTag: 'Health', condSource: 'website_form' }), event()).fire).toBe(true);
  });
  it('an email never fires for a blocked contact, and says why; a task or notice to the owner is not blocked', () => {
    const blocked = event({}, { blockedReason: 'do_not_contact' });
    expect(evaluateRule(rule(), blocked)).toEqual({ fire: false, reason: 'do_not_contact', log: true });
    expect(evaluateRule(rule({ action: 'create_task' }), blocked).fire).toBe(true);
    expect(evaluateRule(rule({ action: 'notify_owner' }), blocked).fire).toBe(true);
    expect(evaluateRule(rule(), event({}, { blockedReason: 'not_opted_in' }))).toMatchObject({ fire: false, reason: 'not_opted_in' });
  });
  it('planRuns turns events and rules into queue items and run-log skips', () => {
    const plan = planRuns([rule({ id: 'a' }), rule({ id: 'b', trigger: 'project_closed' })], [event({ seq: 1 }), event({ seq: 2 }, { blockedReason: 'do_not_contact' })]);
    expect(plan.items).toEqual([{ ruleId: 'a', eventSeq: 1, fireAt: '2026-12-06T15:00:00.000Z' }]);
    expect(plan.skipped).toEqual([{ ruleId: 'a', eventSeq: 2, reason: 'do_not_contact' }]);
  });
});

describe('the email', () => {
  const brand = { portalUrl: 'https://portal.example.test', brandName: 'Example Studio', ownerName: 'Robin Vale', ownerTitle: 'Founder', contactEmail: 'hello@studio.example' };
  it('fills the template, escapes the HTML and always ends with the opt-out line', () => {
    const m = automationEmail({ to: 'a@b.example', toName: 'Dana Reyes', organizationName: 'Harbor <b>Health</b>', subject: 'Hi {firstName}\nBcc: x', body: 'Hello {firstName},\n\nAbout {organization} {unknown}.\n\n{ownerName}', idempotencyKey: 'k' }, brand);
    expect(m.subject).toBe('Hi Dana Bcc: x');
    expect(m.text).toContain('About Harbor <b>Health</b> {unknown}.');
    expect(m.text).toContain(AUTOMATION_OPT_OUT);
    expect(m.html).toContain('Harbor &lt;b&gt;Health&lt;/b&gt;');
    expect(m.html).not.toContain('<b>Health');
    expect(m.html).toContain(AUTOMATION_OPT_OUT);
    expect(m.text).toContain('Robin Vale');
  });
  it('helpers', () => {
    expect(firstNameOf('  Dana Reyes ')).toBe('Dana');
    expect(firstNameOf(null)).toBe('there');
    expect(fillTemplate('{firstName}/{organization}/{ownerName}/{x}', { firstName: 'A', organization: 'B', ownerName: 'C' })).toBe('A/B/C/{x}');
  });
});

let pg: PGlite;
let db: PgDb;
let ctx: ReturnType<typeof setup>;
let mailer: FakeMailer;
const deps = (when: Date, m: FakeMailer | null = mailer) => ({ ...ctx.deps, mailer: m, now: () => when });
const json = async (res: Response) => (await res.json()) as any;
const admin = as(owner);
const asst = as(assistant);

beforeEach(async () => {
  pg = await freshDatabase();
  db = new PgDb(pg);
  await pg.query(`insert into portal.admins (id, email, role) values ($1, $2, 'owner'), ($3, $4, 'assistant')`, [OWNER, owner, ASSISTANT, assistant]);
  mailer = new FakeMailer();
  ctx = setup({ db, mailer });
  ctx.directory.admins.push({ id: OWNER, authUserId: `user-${owner}`, email: owner, role: 'owner' }, { id: ASSISTANT, authUserId: `user-${assistant}`, email: assistant, role: 'assistant' });
  ctx.auth.verifiedFactors.set(`user-${owner}`, 'f1');
  ctx.auth.verifiedFactors.set(`user-${assistant}`, 'f2');
});

/** A lead (or client) with a main contact and one deal. */
async function contact(name: string, over: { origin?: string | null; lifecycle?: string; tags?: string[]; source?: string } = {}) {
  const org = (await pg.query<{ id: string }>(
    `insert into portal.organizations (name, lifecycle, origin, tags, source) values ($1, $2, $3, $4, $5) returning id`,
    [name, over.lifecycle ?? 'lead', over.origin === undefined ? 'inbound' : over.origin, over.tags ?? [], over.source ?? 'website_form'])).rows[0]!.id;
  await pg.query(`insert into portal.crm_contacts (organization_id, name, email, is_main) values ($1, $2, $3, true)`, [org, `${name} Lead`, `${name.toLowerCase()}@example.test`]);
  const deal = (await pg.query<{ id: string }>(`insert into portal.crm_deals (organization_id, title) values ($1, $2) returning id`, [org, name])).rows[0]!.id;
  return { org, deal, email: `${name.toLowerCase()}@example.test` };
}
const book = (org: string, uid: string, starts: Date) =>
  pg.query(`insert into portal.crm_bookings (uid, organization_id, title, starts_at, status) values ($1, $2, 'Discovery call', $3, 'booked')`, [uid, org, starts.toISOString()]);
const overview = async (headers = admin) => json(await ctx.call('/api/admin/automations', { headers }));
const rules = async () => (await overview()).rules as any[];
const log = async () => (await overview()).log as any[];

describe('the screen and who can change it', () => {
  it('ships the starter templates and rules, all Off, and nothing is paused', async () => {
    const o = await overview();
    expect(o.paused).toBe(false);
    expect(o.templates.map((t: any) => t.name)).toEqual(['Follow-up after a discovery call', 'Follow-up after a proposal is sent', 'Review request after a project closes', 'Rebooking after a call that did not happen', 'Referral ask after a project closes']);
    expect(o.rules.map((r: any) => [r.trigger, r.waitDays, r.action, r.enabled, r.timingKey])).toEqual([
      ['call_booked', 1, 'send_email', false, 'call_thankyou'],
      ['proposal_sent', 5, 'send_email', false, 'proposal_checkin'],
      ['project_closed', 7, 'send_email', false, 'review_request'],
      ['call_cancelled', 1, 'send_email', false, 'call_rebook'],
      ['call_missed', 1, 'send_email', false, 'call_rebook'],
      ['deal_quiet', 0, 'create_task', false, 'quiet_qualified'],
      ['deal_quiet', 0, 'create_task', false, 'quiet_proposal'],
      ['project_closed', 14, 'send_email', false, 'referral_ask'],
    ]);
    for (const t of o.templates) expect(t.body).not.toMatch(/—|urgent|rejected|act now|limited time/i);
  });

  it('the owner builds a rule (it starts Off), switches it on, pauses everything and removes it', async () => {
    const tpl = (await overview()).templates[0];
    const made = await ctx.post('/api/admin/automations/rules', { name: 'Check in', trigger: 'lead_stage', triggerStage: 'contacted', waitDays: 3, condLifecycle: 'lead', condTag: 'Health', action: 'send_email', templateId: tpl.id }, admin);
    expect(made.status).toBe(201);
    const r = (await json(made)).rules.at(-1);
    expect(r).toMatchObject({ name: 'Check in', enabled: false, triggerStage: 'contacted', waitDays: 3, condLifecycle: 'lead', condTag: 'Health', templateName: tpl.name });
    expect((await json(await ctx.post(`/api/admin/automations/rules/${r.id}/enabled`, { enabled: true }, admin))).rules.at(-1).enabled).toBe(true);
    expect((await json(await ctx.post('/api/admin/automations/paused', { paused: true }, admin))).paused).toBe(true);
    expect((await ctx.call(`/api/admin/automations/rules/${r.id}`, { method: 'DELETE', headers: { ...admin, 'Content-Type': 'application/json' } })).status).toBe(200);
    expect((await rules()).find((x) => x.id === r.id)).toBeUndefined();
  });

  it('refuses a rule that does not make sense: a stage without the stage trigger, an email with no template, a task with no title', async () => {
    const tpl = (await overview()).templates[0];
    expect((await ctx.post('/api/admin/automations/rules', { name: 'x', trigger: 'call_booked', triggerStage: 'won', action: 'notify_owner' }, admin)).status).toBe(400);
    expect((await ctx.post('/api/admin/automations/rules', { name: 'x', trigger: 'lead_stage', action: 'notify_owner' }, admin)).status).toBe(400);
    expect((await ctx.post('/api/admin/automations/rules', { name: 'x', trigger: 'call_booked', action: 'send_email' }, admin)).status).toBe(400);
    expect((await ctx.post('/api/admin/automations/rules', { name: 'x', trigger: 'call_booked', action: 'create_task' }, admin)).status).toBe(400);
    expect((await ctx.post('/api/admin/automations/rules', { name: 'x', trigger: 'call_booked', waitDays: 99, action: 'send_email', templateId: tpl.id }, admin)).status).toBe(400);
  });

  it('a template that a rule uses cannot be removed; an unused one can', async () => {
    const o = await overview();
    expect((await ctx.call(`/api/admin/automations/templates/${o.templates[0].id}`, { method: 'DELETE', headers: { ...admin, 'Content-Type': 'application/json' } })).status).toBe(409);
    const made = await json(await ctx.post('/api/admin/automations/templates', { name: 'Mine', subject: 'Hello', body: 'Body' }, admin));
    const mine = made.templates.find((t: any) => t.name === 'Mine');
    expect((await json(await ctx.call(`/api/admin/automations/templates/${mine.id}`, { method: 'PUT', headers: { ...admin, 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Mine', subject: 'Hello again', body: 'Body' }) }))).templates.find((t: any) => t.name === 'Mine').subject).toBe('Hello again');
    expect((await ctx.call(`/api/admin/automations/templates/${mine.id}`, { method: 'DELETE', headers: { ...admin, 'Content-Type': 'application/json' } })).status).toBe(200);
  });

  it('the assistant can look but not change anything; a signed-out visitor, a weak sign-in and a client get nothing', async () => {
    const o = await overview();
    expect((await ctx.call('/api/admin/automations', { headers: asst })).status).toBe(200);
    const tpl = o.templates[0];
    const rid = o.rules[0].id;
    const writes: [string, string, unknown][] = [
      ['POST', '/api/admin/automations/rules', { name: 'x', trigger: 'call_booked', action: 'send_email', templateId: tpl.id }],
      ['PUT', `/api/admin/automations/rules/${rid}`, { name: 'x', trigger: 'call_booked', action: 'send_email', templateId: tpl.id }],
      ['POST', `/api/admin/automations/rules/${rid}/enabled`, { enabled: true }],
      ['DELETE', `/api/admin/automations/rules/${rid}`, undefined],
      ['POST', '/api/admin/automations/paused', { paused: true }],
      ['POST', '/api/admin/automations/templates', { name: 'x', subject: 'x', body: 'x' }],
      ['PUT', `/api/admin/automations/templates/${tpl.id}`, { name: 'x', subject: 'x', body: 'x' }],
      ['DELETE', `/api/admin/automations/templates/${tpl.id}`, undefined],
      ['POST', `/api/admin/clients/${tpl.id}/do-not-contact`, { value: true }],
    ];
    for (const [method, url, b] of writes) {
      const res = await ctx.call(url, { method, headers: { ...asst, 'Content-Type': 'application/json' }, body: b === undefined ? undefined : JSON.stringify(b) });
      expect(res.status, `${method} ${url}`).toBe(403);
    }
    // the database refuses too, not only the route
    for (const [fn, args] of [
      ['admin_set_automation_enabled', { id: rid, enabled: true }], ['admin_set_automations_paused', { paused: true }],
      ['admin_save_automation_template', { name: 'x', subject: 'x', body: 'x' }], ['admin_archive_automation_rule', { id: rid }],
    ] as const) {
      const e = await db.rpc(fn, { adminId: ASSISTANT, ...args }).then(() => null, (x) => x);
      expect(e, fn).toBeInstanceOf(DbError);
      expect((e as DbError).reason).toBe('not_owner');
    }
    expect((await ctx.call('/api/admin/automations')).status).toBe(401);
    expect((await ctx.call('/api/admin/automations', { headers: as(owner, 'aal1') })).status).toBeGreaterThanOrEqual(401);
    ctx.directory.people.push({ id: '00000000-0000-4000-8000-0000000000aa', organizationId: '00000000-0000-4000-8000-0000000000bb', authUserId: 'user-c', email: 'c@client.example', displayName: 'C' });
    expect((await ctx.call('/api/admin/automations', { headers: as('c') })).status).toBe(403);
    expect((await rules()).every((r) => r.enabled === false)).toBe(true);
  });
});

async function turnOn(trigger: string, over: Record<string, unknown> = {}) {
  const o = await overview();
  const r = o.rules.find((x: any) => x.trigger === trigger);
  // A starter rule's wait lives in Settings > Follow-up timing, so a wait asked for here goes there.
  if (r.timingKey && 'waitDays' in over) {
    const { waitDays, ...rest } = over;
    await ctx.call(`/api/admin/follow-up-timing/${r.timingKey}`, { method: 'PUT', headers: { ...admin, 'Content-Type': 'application/json' }, body: JSON.stringify({ days: waitDays }) });
    over = rest;
  }
  if (Object.keys(over).length) {
    await ctx.call(`/api/admin/automations/rules/${r.id}`, {
      method: 'PUT', headers: { ...admin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: r.name, trigger: r.trigger, triggerStage: r.triggerStage, waitDays: r.waitDays, timingKey: r.timingKey, action: r.action, templateId: r.templateId, ...over }),
    });
  }
  await ctx.post(`/api/admin/automations/rules/${r.id}/enabled`, { enabled: true }, admin);
  return r.id as string;
}

describe('the flow', () => {
  it('a booked call: the follow-up waits until the day after the call, goes once, and the log says so', async () => {
    const harbor = await contact('Harbor');
    await turnOn('call_booked');
    await book(harbor.org, 'b1', at(2 * HOUR)); // the call is on Tuesday at noon Eastern
    expect(await runAutomations(deps(TUE))).toBe(0); // queued, not due
    expect(mailer.automations).toHaveLength(0);
    expect(await runAutomations(deps(at(DAY - HOUR)))).toBe(0); // Wednesday 9:00: one hour short of a day after the call
    expect(await runAutomations(deps(at(DAY + 2 * HOUR)))).toBe(1); // Wednesday noon
    expect(mailer.automations).toHaveLength(1);
    expect(mailer.automations[0]).toMatchObject({ to: harbor.email, toName: 'Harbor Lead', organizationName: 'Harbor', subject: 'Thank you for our conversation' });
    expect(mailer.automations[0]!.idempotencyKey).toMatch(/^automation-/);
    // again and again: still one
    expect(await runAutomations(deps(at(DAY + 3 * HOUR)))).toBe(0);
    expect(await runAutomations(deps(at(2 * DAY)))).toBe(0);
    expect(mailer.automations).toHaveLength(1);
    expect((await log()).filter((l) => l.result === 'sent')).toMatchObject([{ ruleName: 'Follow up after a discovery call', contact: 'Harbor', trigger: 'call_booked', action: 'send_email', reason: null }]);
  });

  it('one email per rule per contact, even when the call is rebooked, and two overlapping runs claim it once', async () => {
    const harbor = await contact('Harbor');
    await turnOn('call_booked', { waitDays: 0 });
    await book(harbor.org, 'b1', at(-DAY));
    await book(harbor.org, 'b2', at(-DAY + HOUR));
    const noon = at(2 * HOUR);
    const [a, b] = await Promise.all([runAutomations(deps(noon)), runAutomations(deps(noon))]);
    expect(a + b).toBe(1);
    expect(mailer.automations).toHaveLength(1);
    expect(await runAutomations(deps(at(3 * HOUR)))).toBe(0);
    expect((await pg.query(`select 1 from portal.automation_queue where state = 'done'`)).rows).toHaveLength(1);
  });

  it('a cancelled call sends nothing', async () => {
    const harbor = await contact('Harbor');
    await turnOn('call_booked', { waitDays: 0 });
    await book(harbor.org, 'b1', at(-DAY));
    await runAutomations(deps(at(-DAY - 3 * HOUR)));
    await pg.query(`update portal.crm_bookings set status = 'cancelled' where uid = 'b1'`);
    expect(await runAutomations(deps(at(2 * HOUR)))).toBe(0);
    expect((await log()).find((l) => l.result === 'skipped')).toMatchObject({ reason: 'call_cancelled' });
  });

  it('never emails a contact marked do not contact (also when the mark comes after the rule matched), and logs the stop', async () => {
    const harbor = await contact('Harbor');
    const pine = await contact('Pine');
    await turnOn('call_booked', { waitDays: 0 });
    await book(harbor.org, 'b1', at(-DAY));
    await book(pine.org, 'b2', at(-DAY));
    await runAutomations(deps(at(-DAY - 3 * HOUR))); // both queued, not due yet
    expect((await ctx.post(`/api/admin/clients/${harbor.org}/do-not-contact`, { value: true }, admin)).status).toBe(200);
    expect(await runAutomations(deps(at(2 * HOUR)))).toBe(1);
    expect(mailer.automations.map((m) => m.to)).toEqual([pine.email]);
    expect((await log()).find((l) => l.contact === 'Harbor')).toMatchObject({ result: 'skipped', reason: 'do_not_contact' });
    // marked before the event: stopped when matching
    const lake = await contact('Lake');
    await pg.query(`update portal.organizations set do_not_contact = true where id = $1`, [lake.org]);
    await book(lake.org, 'b3', at(-DAY));
    await runAutomations(deps(at(3 * HOUR)));
    expect(mailer.automations).toHaveLength(1);
    expect((await log()).find((l) => l.contact === 'Lake')).toMatchObject({ result: 'skipped', reason: 'do_not_contact' });
  });

  it('everyone on staff can read the do-not-contact mark; only the owner sets it; an unknown contact is not found', async () => {
    const harbor = await contact('Harbor');
    const url = `/api/admin/clients/${harbor.org}/do-not-contact`;
    expect(await json(await ctx.call(url, { headers: asst }))).toEqual({ doNotContact: false });
    expect((await ctx.post(url, { value: true }, asst)).status).toBe(403);
    expect(await json(await ctx.post(url, { value: true }, admin))).toEqual({ doNotContact: true });
    expect(await json(await ctx.call(url, { headers: asst }))).toEqual({ doNotContact: true });
    expect((await ctx.call('/api/admin/clients/00000000-0000-4000-8000-0000000000ff/do-not-contact', { headers: admin })).status).toBe(404);
    expect((await pg.query(`select event from portal.activity_log where event like 'do_not_contact%'`)).rows).toEqual([{ event: 'do_not_contact_on' }]);
  });

  it('never emails a lead who has not reached out: an outbound lead gets nothing, a client or an inbound lead can', async () => {
    const cold = await contact('Cold', { origin: 'outbound' });
    const unknown = await contact('Unknown', { origin: null });
    const asked = await contact('Asked', { origin: 'inbound' });
    const client = await contact('Client', { lifecycle: 'client', origin: 'outbound' });
    await turnOn('proposal_sent', { waitDays: 0 });
    for (const c of [cold, unknown, asked, client]) await pg.query(`update portal.crm_deals set stage = 'proposal_sent', proposal_sent_at = now() where id = $1`, [c.deal]);
    await runAutomations(deps(at(HOUR)));
    expect(mailer.automations.map((m) => m.to).sort()).toEqual([asked.email, client.email].sort());
    const skipped = (await log()).filter((l) => l.result === 'skipped');
    expect(skipped.map((l) => [l.contact, l.reason]).sort()).toEqual([['Cold', 'not_opted_in'], ['Unknown', 'not_opted_in']]);
  });

  it('conditions narrow a rule: a tag rule fires only for contacts with the tag', async () => {
    const tagged = await contact('Tagged', { tags: ['Health'] });
    const plain = await contact('Plain');
    await turnOn('proposal_sent', { waitDays: 0, condTag: 'health' });
    for (const c of [tagged, plain]) await pg.query(`update portal.crm_deals set stage = 'proposal_sent', proposal_sent_at = now() where id = $1`, [c.deal]);
    await runAutomations(deps(at(HOUR)));
    expect(mailer.automations.map((m) => m.to)).toEqual([tagged.email]);
  });

  it('only inside 9:00 to 17:00 Eastern on weekdays; the work waits for the window and is then done', async () => {
    const harbor = await contact('Harbor');
    await turnOn('proposal_sent', { waitDays: 0 });
    await pg.query(`update portal.crm_deals set stage = 'proposal_sent', proposal_sent_at = now() where id = $1`, [harbor.deal]);
    expect(await runAutomations(deps(at(-2 * HOUR)))).toBe(0); // 8:00
    expect(await runAutomations(deps(at(8 * HOUR)))).toBe(0); // 18:00
    expect(await runAutomations(deps(at(5 * DAY)))).toBe(0); // Sunday 10:00
    expect(mailer.automations).toHaveLength(0);
    expect(await runAutomations(deps(at(HOUR)))).toBe(1); // Tuesday 11:00
  });

  it('pause stops everything, and what happened while paused is not replayed on resume; a rule that is off does nothing, even for queued work', async () => {
    const harbor = await contact('Harbor');
    const pine = await contact('Pine');
    const rid = await turnOn('proposal_sent', { waitDays: 0 });
    await ctx.post('/api/admin/automations/paused', { paused: true }, admin);
    await pg.query(`update portal.crm_deals set stage = 'proposal_sent', proposal_sent_at = now() where id = $1`, [harbor.deal]);
    expect(await runAutomations(deps(at(HOUR)))).toBe(0);
    await ctx.post('/api/admin/automations/paused', { paused: false }, admin);
    expect(await runAutomations(deps(at(2 * HOUR)))).toBe(0);
    expect(mailer.automations).toHaveLength(0);
    // an event after resume fires; then switching the rule off before it is sent stops it
    await pg.query(`update portal.crm_deals set stage = 'proposal_sent', proposal_sent_at = now() where id = $1`, [pine.deal]);
    await runAutomations(deps(at(-3 * HOUR))); // queued while outside the window
    await ctx.post(`/api/admin/automations/rules/${rid}/enabled`, { enabled: false }, admin);
    expect(await runAutomations(deps(at(3 * HOUR)))).toBe(0);
    expect((await log()).find((l) => l.contact === 'Pine')).toMatchObject({ result: 'skipped', reason: 'rule_off' });
  });

  it('without a mailer (no RESEND_API_KEY) nothing is pulled and nothing is marked; it all goes out once the key is there', async () => {
    const harbor = await contact('Harbor');
    await turnOn('proposal_sent', { waitDays: 0 });
    await pg.query(`update portal.crm_deals set stage = 'proposal_sent', proposal_sent_at = now() where id = $1`, [harbor.deal]);
    expect(await runAutomations(deps(at(HOUR), null))).toBe(0);
    expect((await pg.query(`select last_event_seq from portal.automation_settings`)).rows[0]).toEqual({ last_event_seq: 0 });
    expect((await pg.query(`select 1 from portal.automation_queue`)).rows).toHaveLength(0);
    expect(await runAutomations(deps(at(2 * HOUR)))).toBe(1);
  });

  it('a failed send is tried again, at most 3 times, and then written to the log as failed', async () => {
    const harbor = await contact('Harbor');
    await turnOn('proposal_sent', { waitDays: 0 });
    await pg.query(`update portal.crm_deals set stage = 'proposal_sent', proposal_sent_at = now() where id = $1`, [harbor.deal]);
    mailer.failFor.add(harbor.email);
    for (let i = 0; i < 4; i++) await runAutomations(deps(at(HOUR + i * 20 * 60_000)));
    expect(mailer.automations).toHaveLength(0);
    expect((await pg.query(`select state, tries from portal.automation_queue`)).rows).toEqual([{ state: 'gave_up', tries: 3 }]);
    expect((await log()).filter((l) => l.result === 'failed')).toHaveLength(1);
  });

  it('a task lands on Today and the owner is told, once each; the contact is not emailed', async () => {
    const harbor = await contact('Harbor');
    await Promise.resolve(ctx.post('/api/admin/automations/rules', { name: 'Call them', trigger: 'proposal_sent', waitDays: 0, action: 'create_task', taskTitle: 'Call {organization} about the proposal' }, admin)).then(async (r) => {
      const made = (await json(r)).rules.at(-1);
      await ctx.post(`/api/admin/automations/rules/${made.id}/enabled`, { enabled: true }, admin);
    });
    await Promise.resolve(ctx.post('/api/admin/automations/rules', { name: 'Tell me', trigger: 'proposal_sent', waitDays: 0, action: 'notify_owner' }, admin)).then(async (r) => {
      const made = (await json(r)).rules.at(-1);
      await ctx.post(`/api/admin/automations/rules/${made.id}/enabled`, { enabled: true }, admin);
    });
    await pg.query(`update portal.crm_deals set stage = 'proposal_sent', proposal_sent_at = now() where id = $1`, [harbor.deal]);
    await runAutomations(deps(at(HOUR)));
    await runAutomations(deps(at(2 * HOUR)));
    expect((await pg.query(`select title, organization_id from portal.crm_tasks`)).rows).toEqual([{ title: 'Call Harbor about the proposal', organization_id: harbor.org }]);
    const bell = (await pg.query<{ title: string }>(`select title from portal.notifications where event = 'automation'`)).rows;
    expect(bell).toEqual([{ title: 'Automation: Tell me (Harbor)' }]);
    expect(mailer.automations).toHaveLength(0);
    expect((await log()).map((l) => l.result).sort()).toEqual(['owner_notified', 'task_created']);
  });

  it('events from the other triggers are recorded: stage, step, deliverable, project closed, invoices', async () => {
    const harbor = await contact('Harbor');
    await pg.query(`insert into portal.crm_deal_stage_history (deal_id, from_stage, to_stage) values ($1, 'to_contact', 'contacted')`, [harbor.deal]);
    const kinds = async () => (await pg.query<{ kind: string }>(`select kind from portal.automation_events order by seq`)).rows.map((r) => r.kind);
    expect(await kinds()).toEqual(['lead_stage']);
    const o = (await pg.query<{ id: string }>(`insert into portal.organizations (name, people_limit) values ('Pine', 3) returning id`)).rows[0]!.id;
    const approver = (await pg.query<{ id: string }>(`insert into portal.people (organization_id, email, display_name) values ($1, 'a@pine.example', 'A') returning id`, [o])).rows[0]!.id;
    const project = (await pg.query<{ id: string }>(`insert into portal.projects (organization_id, name, approver_person_id) values ($1, 'Course', $2) returning id`, [o, approver])).rows[0]!.id;
    await db.rpc('admin_move_to_project_phase', { adminId: OWNER, projectId: project });
    const step = (await pg.query<{ id: string }>(`insert into portal.steps (project_id, type, for_whom, title, sort_order) values ($1, 'acknowledge', 'client_team', 'Read it', 900) returning id`, [project])).rows[0]!.id;
    await pg.query(`update portal.steps set status = 'done', completed_by_admin = '${OWNER}', completed_at = now() where id = $1`, [step]);
    await pg.query(`update portal.deliverables set status = 'approved', approved_at = now() where project_id = $1 and kind = 'design_document'`, [project]);
    await pg.query(`update portal.projects set phase = 'closed' where id = $1`, [project]);
    await pg.query(`insert into portal.invoices (organization_id, project_id, label, amount_cents, status, created_by_admin, sent_on) values ($1, $2, 'Deposit', 1000, 'sent', $3, current_date)`, [o, project, OWNER]);
    await pg.query(`update portal.invoices set status = 'paid', paid_on = current_date where organization_id = $1`, [o]);
    expect(await kinds()).toEqual(['lead_stage', 'step_done', 'deliverable_approved', 'project_closed', 'invoice_sent', 'invoice_paid']);
  });
});

describe('two clients, and the log that cannot change', () => {
  it('a rule fires only for the contact the event is about; the other contact gets no email, task or log row', async () => {
    const harbor = await contact('Harbor');
    const pine = await contact('Pine');
    await turnOn('proposal_sent', { waitDays: 0 });
    await pg.query(`update portal.crm_deals set stage = 'proposal_sent', proposal_sent_at = now() where id = $1`, [harbor.deal]);
    await runAutomations(deps(at(HOUR)));
    expect(mailer.automations.map((m) => m.to)).toEqual([harbor.email]);
    expect((await log()).every((l) => l.organizationId === harbor.org)).toBe(true);
    expect((await pg.query(`select 1 from portal.automation_queue where organization_id = $1`, [pine.org])).rows).toHaveLength(0);
  });

  it('the run log and the events can never be changed or deleted; the tables are closed to everyone but the service role', async () => {
    const harbor = await contact('Harbor');
    await turnOn('proposal_sent', { waitDays: 0 });
    await pg.query(`update portal.crm_deals set stage = 'proposal_sent', proposal_sent_at = now() where id = $1`, [harbor.deal]);
    await runAutomations(deps(at(HOUR)));
    await expect(pg.query(`update portal.automation_log set reason = 'x'`)).rejects.toThrow(/append_only/);
    await expect(pg.query(`update portal.automation_events set kind = 'step_done'`)).rejects.toThrow(/append_only/);
    for (const t of ['automation_log', 'automation_events']) await expect(pg.query(`delete from portal.${t}`)).rejects.toThrow(/append_only/);
    for (const t of ['automation_settings', 'automation_templates', 'automation_rules', 'automation_events', 'automation_queue', 'automation_log']) {
      const r = await pg.query<{ relrowsecurity: boolean }>(`select relrowsecurity from pg_class where oid = ('portal.' || $1)::regclass`, [t]);
      expect(r.rows[0]!.relrowsecurity, t).toBe(true);
      expect((await pg.query(`select 1 from pg_policies where schemaname = 'portal' and tablename = $1`, [t])).rows, t).toHaveLength(0);
    }
  });
});

// ---------------------------------------------------------------- Follow-up timing (migration 0069)

describe('evaluateRule with the follow-up timing list (pure)', () => {
  const keyed = (over: Partial<RuleFacts> = {}) => rule({ timingKey: 'proposal_checkin', waitDays: 5, ...over });
  it("uses the contact's own number when there is one", () => {
    expect(evaluateRule(keyed(), event({}, { timing: { proposal_checkin: 3 } }))).toEqual({ fire: true, fireAt: '2026-12-04T15:00:00.000Z' });
    expect(evaluateRule(keyed(), event({}, { timing: { referral_ask: 2 } }))).toEqual({ fire: true, fireAt: '2026-12-06T15:00:00.000Z' });
  });
  it('a contact set to no follow-up gets none, and it is logged', () => {
    expect(evaluateRule(keyed(), event({}, { timing: { proposal_checkin: null } }))).toEqual({ fire: false, reason: 'no_follow_up', log: true });
  });
  it('a quiet-deal rule has no wait of its own to override', () => {
    const quiet = rule({ trigger: 'deal_quiet', triggerStage: 'proposal_sent', waitDays: 0, timingKey: 'quiet_proposal', action: 'create_task' });
    expect(evaluateRule(quiet, event({ kind: 'deal_quiet', detail: { stage: 'proposal_sent' } }, { timing: { quiet_proposal: 30 } }))).toEqual({ fire: true, fireAt: '2026-12-01T15:00:00.000Z' });
  });
});

describe('Settings > Follow-up timing', () => {
  const put = (url: string, body: unknown, headers = admin) => ctx.call(url, { method: 'PUT', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const del = (url: string, headers = admin) => ctx.call(url, { method: 'DELETE', headers: { ...headers, 'Content-Type': 'application/json' } });
  const screen = async (headers = admin) => json(await ctx.call('/api/admin/follow-up-timing', { headers }));
  const timing = async (key: string) => (await screen()).timings.find((t: any) => t.key === key);
  const queue = async () => (await pg.query<{ state: string; fire_at: Date; rule_id: string }>(`select state, fire_at, rule_id from portal.automation_queue order by created_at`)).rows;
  const proposal = (deal: string) => pg.query(`update portal.crm_deals set stage = 'proposal_sent', proposal_sent_at = now() where id = $1`, [deal]);

  it('lists every moment with its default, its factory number and the rules that follow it', async () => {
    const s = await screen();
    expect(s.timings.map((t: any) => [t.key, t.days])).toEqual([['call_thankyou', 1], ['proposal_checkin', 5], ['call_rebook', 1], ['quiet_qualified', 14], ['quiet_proposal', 7], ['quiet_lead', 21], ['review_request', 7], ['referral_ask', 14]]);
    expect((await timing('call_rebook')).rules.map((r: any) => r.name)).toEqual(['Rebook after a cancelled call', 'Rebook after a missed call']);
    expect((await timing('quiet_lead')).rules).toEqual([]);
    expect(s.overrides).toEqual([]);
  });

  it('the owner changes a default and the rule follows it; the assistant can read but not change; 0 to 60 only', async () => {
    expect((await put('/api/admin/follow-up-timing/proposal_checkin', { days: 3 })).status).toBe(200);
    expect((await timing('proposal_checkin')).days).toBe(3);
    expect((await rules()).find((r) => r.timingKey === 'proposal_checkin').waitDays).toBe(3);
    expect((await put('/api/admin/follow-up-timing/proposal_checkin', { days: 9 }, asst)).status).toBe(403);
    expect((await ctx.call('/api/admin/follow-up-timing', { headers: asst })).status).toBe(200);
    expect((await put('/api/admin/follow-up-timing/proposal_checkin', { days: 61 })).status).toBe(400);
    expect((await put('/api/admin/follow-up-timing/proposal_checkin', { days: -1 })).status).toBe(400);
    expect((await put('/api/admin/follow-up-timing/nonsense', { days: 2 })).status).toBe(404);
    expect((await ctx.post('/api/admin/follow-up-timing/proposal_checkin/reset', {}, admin)).status).toBe(200);
    expect(await timing('proposal_checkin')).toMatchObject({ days: 5, factoryDays: 5 });
    expect((await rules()).find((r) => r.timingKey === 'proposal_checkin').waitDays).toBe(5);
    const events = (await pg.query<{ event: string }>(`select event from portal.activity_log where event like 'follow_up%' order by id`)).rows.map((r) => r.event);
    expect(events).toEqual(['follow_up_default_set', 'follow_up_default_set']);
  });

  it('a rule chooses its wait: a timing from the list, or its own number', async () => {
    const tplId = (await overview()).templates[0].id;
    const base = { name: 'Chooser', trigger: 'proposal_sent', action: 'send_email', templateId: tplId };
    const listed = await json(await ctx.post('/api/admin/automations/rules', { ...base, waitDays: 40, timingKey: 'proposal_checkin' }, admin));
    expect(listed.rules.find((r: any) => r.name === 'Chooser')).toMatchObject({ timingKey: 'proposal_checkin', waitDays: 5 });
    await put('/api/admin/follow-up-timing/proposal_checkin', { days: 4 });
    expect((await rules()).find((r) => r.name === 'Chooser').waitDays).toBe(4);
    expect((await timing('proposal_checkin')).rules.map((r: any) => r.name)).toContain('Chooser');
    const id = (await rules()).find((r) => r.name === 'Chooser').id;
    // switch to its own number: no longer follows the list
    const own = await json(await put(`/api/admin/automations/rules/${id}`, { ...base, waitDays: 12, timingKey: null }));
    expect(own.rules.find((r: any) => r.id === id)).toMatchObject({ timingKey: null, waitDays: 12 });
    await put('/api/admin/follow-up-timing/proposal_checkin', { days: 6 });
    expect((await rules()).find((r) => r.id === id).waitDays).toBe(12);
    expect((await timing('proposal_checkin')).rules.map((r: any) => r.name)).not.toContain('Chooser');
    // a quiet row is not a wait, and a made-up key is refused
    expect((await put(`/api/admin/automations/rules/${id}`, { ...base, timingKey: 'quiet_lead' })).status).toBe(400);
    expect((await put(`/api/admin/automations/rules/${id}`, { ...base, timingKey: 'nonsense' })).status).toBe(400);
  });

  it('the owner adds a timing, rules use it, it cannot be deleted while used, and starter rows stay', async () => {
    const tplId = (await overview()).templates[0].id;
    const added = await json(await ctx.post('/api/admin/follow-up-timing', { label: 'Gentle nudge', days: 10 }, admin));
    const t = added.timings.find((x: any) => x.label === 'Gentle nudge');
    expect(t).toMatchObject({ days: 10, factoryDays: 10, custom: true, forRules: true, rules: [] });
    expect(added.timings.filter((x: any) => !x.forRules).map((x: any) => x.key)).toEqual(['quiet_qualified', 'quiet_proposal', 'quiet_lead']);
    expect((await ctx.post('/api/admin/follow-up-timing', { label: 'gentle nudge', days: 3 }, admin)).status).toBe(400);
    expect((await ctx.post('/api/admin/follow-up-timing', { label: 'Too long', days: 61 }, admin)).status).toBe(400);
    expect((await ctx.post('/api/admin/follow-up-timing', { label: 'Nope', days: 3 }, asst)).status).toBe(403);
    const made = await json(await ctx.post('/api/admin/automations/rules', { name: 'Nudge rule', trigger: 'proposal_sent', action: 'send_email', templateId: tplId, timingKey: t.key }, admin));
    const rule = made.rules.find((r: any) => r.name === 'Nudge rule');
    expect(rule).toMatchObject({ timingKey: t.key, waitDays: 10 });
    expect((await timing(t.key)).rules.map((r: any) => r.name)).toEqual(['Nudge rule']);
    expect((await del(`/api/admin/follow-up-timing/${t.key}`)).status).toBe(400);
    expect((await del('/api/admin/follow-up-timing/call_thankyou')).status).toBe(403);
    expect((await del(`/api/admin/follow-up-timing/${t.key}`, asst)).status).toBe(403);
    await put(`/api/admin/automations/rules/${rule.id}`, { name: 'Nudge rule', trigger: 'proposal_sent', action: 'send_email', templateId: tplId, waitDays: 10, timingKey: null });
    expect((await del(`/api/admin/follow-up-timing/${t.key}`)).status).toBe(200);
    expect((await screen()).timings.some((x: any) => x.key === t.key)).toBe(false);
  });

  it('a rule that follows its own timing uses a contact\'s number for it', async () => {
    const tplId = (await overview()).templates[0].id;
    const added = await json(await ctx.post('/api/admin/follow-up-timing', { label: 'Slow follow-up', days: 9 }, admin));
    const t = added.timings.find((x: any) => x.label === 'Slow follow-up');
    await ctx.post('/api/admin/automations/rules', { name: 'Slow rule', trigger: 'proposal_sent', action: 'send_email', templateId: tplId, timingKey: t.key }, admin);
    const id = (await rules()).find((r) => r.name === 'Slow rule').id;
    await ctx.post(`/api/admin/automations/rules/${id}/enabled`, { enabled: true }, admin);
    const harbor = await contact('Harbor');
    await put(`/api/admin/clients/${harbor.org}/follow-up/${t.key}`, { mode: 'custom', days: 2 });
    await proposal(harbor.deal);
    await runAutomations(deps(at(HOUR)));
    const base = (await pg.query<{ occurred_at: Date }>(`select occurred_at from portal.automation_events where kind = 'proposal_sent'`)).rows[0]!.occurred_at.getTime();
    expect((await queue()).find((q: any) => q.rule_id === id)!.fire_at.getTime()).toBe(base + 2 * DAY);
  });

  it('a goes-quiet rule always takes the quiet row for its stage', async () => {
    const o = await overview();
    const q = o.rules.find((r: any) => r.trigger === 'deal_quiet' && r.triggerStage === 'in_conversation');
    const saved = await json(await put(`/api/admin/automations/rules/${q.id}`, { name: q.name, trigger: 'deal_quiet', triggerStage: 'proposal_sent', waitDays: 30, timingKey: 'call_thankyou', action: 'create_task', taskTitle: 'Follow up with {organization}' }));
    expect(saved.rules.find((r: any) => r.id === q.id)).toMatchObject({ triggerStage: 'proposal_sent', timingKey: 'quiet_proposal', waitDays: 0 });
  });

  it("a contact's own number beats the default, and reset puts the default back, also for work already waiting", async () => {
    const harbor = await contact('Harbor');
    await turnOn('proposal_sent');
    await proposal(harbor.deal);
    await runAutomations(deps(at(HOUR)));
    const base = (await pg.query<{ occurred_at: Date }>(`select occurred_at from portal.automation_events where kind = 'proposal_sent'`)).rows[0]!.occurred_at.getTime();
    expect((await queue())[0]!.fire_at.getTime()).toBe(base + 5 * DAY);
    const card = await json(await put(`/api/admin/clients/${harbor.org}/follow-up/proposal_checkin`, { mode: 'custom', days: 2 }));
    expect(card.moments.find((m: any) => m.key === 'proposal_checkin')).toMatchObject({ custom: true, days: 2, none: false, defaultDays: 5 });
    expect((await queue())[0]!.fire_at.getTime()).toBe(base + 2 * DAY);
    expect((await screen()).overrides).toMatchObject([{ organizationId: harbor.org, contact: 'Harbor', key: 'proposal_checkin', days: 2, defaultDays: 5 }]);
    const back = await json(await del(`/api/admin/clients/${harbor.org}/follow-up/proposal_checkin`));
    expect(back.moments.find((m: any) => m.key === 'proposal_checkin')).toMatchObject({ custom: false, days: 5 });
    expect((await queue())[0]!.fire_at.getTime()).toBe(base + 5 * DAY);
    expect((await screen()).overrides).toEqual([]);
  });

  it('the contact number is used when the event is read, too', async () => {
    const harbor = await contact('Harbor');
    await turnOn('proposal_sent');
    await put(`/api/admin/clients/${harbor.org}/follow-up/proposal_checkin`, { mode: 'custom', days: 1 });
    await proposal(harbor.deal);
    await runAutomations(deps(at(HOUR)));
    const base = (await pg.query<{ occurred_at: Date }>(`select occurred_at from portal.automation_events where kind = 'proposal_sent'`)).rows[0]!.occurred_at.getTime();
    expect((await queue())[0]!.fire_at.getTime()).toBe(base + DAY);
  });

  it('"No follow-up" for a contact skips waiting work and new work, with a log line; other contacts are unaffected', async () => {
    const harbor = await contact('Harbor');
    const other = await contact('Other');
    await turnOn('proposal_sent');
    await proposal(harbor.deal);
    await runAutomations(deps(at(HOUR)));
    await put(`/api/admin/clients/${harbor.org}/follow-up/proposal_checkin`, { mode: 'none' });
    expect((await queue())[0]!.state).toBe('skipped');
    await proposal(other.deal);
    await put(`/api/admin/clients/${other.org}/follow-up/proposal_checkin`, { mode: 'none' });
    await runAutomations(deps(at(2 * HOUR)));
    expect((await log()).map((l) => [l.contact, l.result, l.reason]).sort()).toEqual([['Harbor', 'skipped', 'no_follow_up'], ['Other', 'skipped', 'no_follow_up']]);
    expect((await json(await ctx.call(`/api/admin/clients/${harbor.org}/follow-up`, { headers: admin }))).moments.find((m: any) => m.key === 'proposal_checkin')).toMatchObject({ none: true, custom: true, days: null });
  });

  it('changing a default moves work that is already waiting', async () => {
    const harbor = await contact('Harbor');
    await turnOn('proposal_sent');
    await proposal(harbor.deal);
    await runAutomations(deps(at(HOUR)));
    const base = (await pg.query<{ occurred_at: Date }>(`select occurred_at from portal.automation_events where kind = 'proposal_sent'`)).rows[0]!.occurred_at.getTime();
    await put('/api/admin/follow-up-timing/proposal_checkin', { days: 8 });
    expect((await queue())[0]!.fire_at.getTime()).toBe(base + 8 * DAY);
  });

  it('only the owner sets a contact number; the assistant can read the card; reset all clears every number', async () => {
    const a = await contact('Alpha');
    const b = await contact('Beta');
    expect((await put(`/api/admin/clients/${a.org}/follow-up/call_rebook`, { mode: 'custom', days: 2 }, asst)).status).toBe(403);
    expect((await ctx.call(`/api/admin/clients/${a.org}/follow-up`, { headers: asst })).status).toBe(200);
    expect((await put(`/api/admin/clients/${a.org}/follow-up/call_rebook`, { mode: 'custom', days: 99 })).status).toBe(400);
    expect((await put(`/api/admin/clients/${a.org}/follow-up/call_rebook`, { mode: 'later' })).status).toBe(400);
    await put(`/api/admin/clients/${a.org}/follow-up/call_rebook`, { mode: 'custom', days: 2 });
    await put(`/api/admin/clients/${b.org}/follow-up/quiet_proposal`, { mode: 'none' });
    expect((await screen()).overrides).toHaveLength(2);
    expect((await ctx.post('/api/admin/follow-up-timing/reset-all-contacts', {}, asst)).status).toBe(403);
    expect((await json(await ctx.post('/api/admin/follow-up-timing/reset-all-contacts', {}, admin))).overrides).toEqual([]);
    await put(`/api/admin/clients/${a.org}/follow-up/call_rebook`, { mode: 'custom', days: 2 });
    await put(`/api/admin/clients/${a.org}/follow-up/quiet_proposal`, { mode: 'custom', days: 3 });
    const all = await json(await del(`/api/admin/clients/${a.org}/follow-up`));
    expect(all.moments.every((m: any) => !m.custom)).toBe(true);
  });

  it('the timing tables are closed to everyone but the service role', async () => {
    for (const t of ['follow_up_timing', 'follow_up_overrides']) {
      const r = await pg.query<{ relrowsecurity: boolean }>(`select relrowsecurity from pg_class where oid = ('portal.' || $1)::regclass`, [t]);
      expect(r.rows[0]!.relrowsecurity, t).toBe(true);
      expect((await pg.query(`select 1 from pg_policies where schemaname = 'portal' and tablename = $1`, [t])).rows, t).toHaveLength(0);
    }
  });

  it('the proposal check-in stops when the deal has moved on (the stage is checked again when it is due)', async () => {
    const won = await contact('Won');
    const still = await contact('Still');
    await turnOn('proposal_sent');
    for (const c of [won, still]) await proposal(c.deal);
    await runAutomations(deps(at(HOUR)));
    await pg.query(`update portal.crm_deals set stage = 'won' where id = $1`, [won.deal]);
    await runAutomations(deps(at(DAY * 6)));
    expect(mailer.automations.map((m) => m.to)).toEqual([still.email]);
    expect((await log()).find((l) => l.contact === 'Won')).toMatchObject({ result: 'skipped', reason: 'stage_changed' });
  });

  it('rebooking after a cancelled call: one email the next day, unless a new call is booked', async () => {
    const harbor = await contact('Harbor');
    const reb = await contact('Rebooked');
    await turnOn('call_cancelled');
    for (const [c, uid] of [[harbor, 'h1'], [reb, 'r1']] as const) {
      await book(c.org, uid, at(2 * HOUR));
      // The cancel trigger stamps its event with the database's real now(), which is days before the test clock on most weekdays. Record the event first at the test clock (cancelled Tuesday 10:00); the trigger's own event for the same call is then ignored.
      await pg.query(`select portal.emit_automation_event('call_cancelled', $1, $2, jsonb_build_object('startsAt', $3::text, 'bookingUid', $2::text), $4)`, [c.org, uid, at(2 * HOUR).toISOString(), at(0).toISOString()]);
      await pg.query(`update portal.crm_bookings set status = 'cancelled' where uid = $1`, [uid]);
    }
    await book(reb.org, 'r2', at(10 * DAY));
    await runAutomations(deps(at(HOUR)));
    expect(mailer.automations).toHaveLength(0);
    await runAutomations(deps(at(DAY)));
    expect(mailer.automations.map((m) => m.to)).toEqual([harbor.email]);
    expect((await log()).find((l) => l.contact === 'Rebooked')).toMatchObject({ result: 'skipped', reason: 'already_rebooked' });
    await runAutomations(deps(at(2 * DAY)));
    expect(mailer.automations).toHaveLength(1);
  });

  it('"Call missed": only the owner can press it; it adds a note, an event and, with the rule On, one rebooking email', async () => {
    const harbor = await contact('Harbor');
    await turnOn('call_missed');
    ctx.advance(TUE.getTime() - ctx.now().getTime()); // the app clock reads Tuesday morning, as in the other flows
    expect((await ctx.post(`/api/admin/clients/${harbor.org}/call-missed`, {}, asst)).status).toBe(403);
    expect((await ctx.post(`/api/admin/clients/${harbor.org}/call-missed`, {}, admin)).status).toBe(200);
    expect((await pg.query(`select title from portal.crm_timeline where title = 'Call marked as missed'`)).rows).toHaveLength(1);
    await runAutomations(deps(at(HOUR)));
    expect(mailer.automations).toHaveLength(0); // waits one day
    await runAutomations(deps(at(DAY)));
    expect(mailer.automations.map((m) => m.to)).toEqual([harbor.email]);
    expect(mailer.automations[0]!.subject).toBe('Would you like to find another time?');
  });

  describe('a deal that goes quiet', () => {
    const qualified = (deal: string) => pg.query(`update portal.crm_deals set stage = 'in_conversation' where id = $1`, [deal]);
    const tasks = async () => (await pg.query<{ title: string }>(`select title from portal.crm_tasks order by id`)).rows.map((r) => r.title);

    it('makes one task on Today after the quiet days, and only while a rule for that stage is On', async () => {
      const harbor = await contact('Harbor');
      await qualified(harbor.deal);
      await runAutomations(deps(at(20 * DAY))); // no rule is On yet
      expect(await tasks()).toEqual([]);
      await turnOn('deal_quiet'); // the first quiet-deal rule is for Qualified
      await runAutomations(deps(at(8 * DAY))); // not quiet for 14 days yet
      expect(await tasks()).toEqual([]);
      await runAutomations(deps(at(15 * DAY)));
      expect(await tasks()).toEqual(['Follow up with Harbor']);
      await runAutomations(deps(at(16 * DAY)));
      expect(await tasks()).toEqual(['Follow up with Harbor']);
    });

    it("follows the default, the contact's own number, no follow-up, and a follow-up date set on the deal", async () => {
      const a = await contact('Alpha');
      const b = await contact('Beta');
      const c = await contact('Gamma');
      const d = await contact('Delta');
      for (const x of [a, b, c, d]) await qualified(x.deal);
      await turnOn('deal_quiet');
      await put(`/api/admin/clients/${b.org}/follow-up/quiet_qualified`, { mode: 'custom', days: 30 });
      await put(`/api/admin/clients/${c.org}/follow-up/quiet_qualified`, { mode: 'none' });
      await pg.query(`update portal.crm_deals set follow_up_on = $2 where id = $1`, [d.deal, new Date(at(20 * DAY).getTime() + DAY).toISOString().slice(0, 10)]);
      await runAutomations(deps(at(15 * DAY)));
      expect(await tasks()).toEqual(['Follow up with Alpha']);
      await put('/api/admin/follow-up-timing/quiet_qualified', { days: 10 });
      await runAutomations(deps(at(35 * DAY)));
      // Delta's follow-up date has passed by then, so it counts again; Gamma is set to no follow-up
      expect((await tasks()).sort()).toEqual(['Follow up with Alpha', 'Follow up with Beta', 'Follow up with Delta']);
    });

    it('does not create the task for a deal that has had recent activity or has moved on', async () => {
      const busy = await contact('Busy');
      const gone = await contact('Gone');
      for (const x of [busy, gone]) await qualified(x.deal);
      await turnOn('deal_quiet');
      await pg.query(`insert into portal.crm_deal_stage_history (deal_id, from_stage, to_stage, created_at) values ($1, 'in_conversation', 'in_conversation', $2)`, [busy.deal, at(10 * DAY).toISOString()]);
      await pg.query(`update portal.crm_deals set stage = 'won' where id = $1`, [gone.deal]);
      await runAutomations(deps(at(15 * DAY))); // Busy was last active 5 days ago
      expect(await tasks()).toEqual([]);
      await runAutomations(deps(at(29 * DAY))); // now Busy has been quiet for 19 days
      expect(await tasks()).toEqual(['Follow up with Busy']);
    });
  });

  it('quiet leads follow the timing list: the number comes from it and a contact can be hidden with "no follow-up"', async () => {
    const a = await contact('Alpha');
    const b = await contact('Beta');
    await pg.query(`update portal.crm_deals set stage = 'contacted'`);
    expect((await db.rpc<{ quietDays: number }>('crm_pipeline_settings', {})).quietDays).toBe(21);
    await put('/api/admin/follow-up-timing/quiet_lead', { days: 10 });
    expect((await db.rpc<{ quietDays: number }>('crm_pipeline_settings', {})).quietDays).toBe(10);
    const later = at(12 * DAY).toISOString();
    expect(((await db.rpc<any[]>('crm_quiet_leads', { now: later })).map((q) => q.organizationName)).sort()).toEqual(['Alpha', 'Beta']);
    await put(`/api/admin/clients/${b.org}/follow-up/quiet_lead`, { mode: 'none' });
    expect((await db.rpc<any[]>('crm_quiet_leads', { now: later })).map((q) => q.organizationName)).toEqual(['Alpha']);
    void a;
  });
});

// ---------------------------------------------------------------- Settings updates need WHERE (migration 0074)
describe('automation settings updates (migration 0074)', () => {
  it('every update of the one-row settings table has a WHERE clause, because the API layer refuses one without', async () => {
    const { readFileSync } = await import('node:fs');
    const sql = readFileSync(new URL('../supabase/migrations/0074_automation_settings_where.sql', import.meta.url), 'utf8').replace(/--[^\n]*/g, '');
    const updates = sql.match(/update\s+portal\.automation_settings[^;]*;/gi) ?? [];
    expect(updates.length).toBe(3);
    for (const u of updates) expect(u).toMatch(/\bwhere\s+id\s*;/i);
  });
});
