import { beforeEach, describe, expect, it } from 'vitest';
import { setup } from './helpers';
import { freshDatabase, PgDb } from './pgDb';
import type { PGlite } from '@electric-sql/pglite';

const OWNER = 'owner@trts.example';
const ASSISTANT = 'assistant@trts.example';
const CLIENT = 'dana@harbor.example';
const OWNER_ID = '00000000-0000-4000-8000-000000000001';
const ASSISTANT_ID = '00000000-0000-4000-8000-000000000002';
const asStaff = (email: string, aal = 'aal2') => ({ Cookie: `trts_session=tok:user-${email}:${aal}` });
const json = { 'Content-Type': 'application/json' };

let pg: PGlite;
let ctx: ReturnType<typeof setup>;

beforeEach(async () => {
  pg = await freshDatabase();
  await pg.query(`insert into portal.admins (id, email, role) values ($1, $2, 'owner'), ($3, $4, 'assistant')`, [
    OWNER_ID, OWNER, ASSISTANT_ID, ASSISTANT,
  ]);
  ctx = setup({ db: new PgDb(pg) });
  ctx.directory.admins.push(
    { id: OWNER_ID, authUserId: `user-${OWNER}`, email: OWNER, role: 'owner' },
    { id: ASSISTANT_ID, authUserId: `user-${ASSISTANT}`, email: ASSISTANT, role: 'assistant' },
  );
  ctx.auth.verifiedFactors.set(`user-${OWNER}`, 'f1');
  ctx.auth.verifiedFactors.set(`user-${ASSISTANT}`, 'f2');
});

const lead = (extra: Record<string, unknown> = {}) => ({
  organizationName: 'Youth camp nonprofit',
  contactName: 'Jordan P.',
  email: 'Jordan@Camp.example',
  source: 'Cal.com',
  tags: ['Youth-serving'],
  ...extra,
});

async function addLead(extra: Record<string, unknown> = {}) {
  const res = await ctx.call('/api/admin/crm/leads', {
    method: 'POST', headers: { ...asStaff(OWNER), ...json }, body: JSON.stringify({ force: true, ...lead(extra) }),
  });
  return { res, body: (await res.json()) as any };
}

describe('CRM leads and pipeline', () => {
  it('the owner adds a lead; it shows on the board, the list and the record', async () => {
    const { res, body } = await addLead();
    expect(res.status).toBe(201);

    const board = (await (await ctx.call('/api/admin/crm/board', { headers: asStaff(OWNER) })).json()) as any;
    expect(board.cards).toHaveLength(1);
    expect(board.cards[0]).toMatchObject({ stage: 'to_contact', organizationName: 'Youth camp nonprofit', lifecycle: 'lead' });

    const list = (await (await ctx.call('/api/admin/crm/contacts', { headers: asStaff(OWNER) })).json()) as any;
    expect(list.contacts[0]).toMatchObject({ name: 'Youth camp nonprofit', lifecycle: 'lead', contactName: 'Jordan P.', tags: ['Youth-serving'] });
    expect(list.contacts[0].createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T/); // when it entered the funnel, for the year and month filter

    const record = (await (await ctx.call(`/api/admin/crm/contacts/${body.organizationId}`, { headers: asStaff(OWNER) })).json()) as any;
    expect(record.contacts[0]).toMatchObject({ email: 'jordan@camp.example', isMain: true });
    expect(record.timeline.map((t: any) => t.kind)).toEqual(['lead_created']);
  });

  it('the owner marks a proposal sent: date on the board and record, logged on the timeline, and can be undone', async () => {
    const { body } = await addLead();
    const mark = (sent: boolean) => ctx.call(`/api/admin/crm/deals/${body.dealId}/proposal-sent`, {
      method: 'POST', headers: { ...asStaff(OWNER), ...json }, body: JSON.stringify({ sent }),
    });
    let board = (await (await ctx.call('/api/admin/crm/board', { headers: asStaff(OWNER) })).json()) as any;
    expect(board.cards[0]).toMatchObject({ contactEmail: 'jordan@camp.example', proposalSentAt: null });
    // only possible once the deal is at Qualified or Proposal
    expect((await mark(true)).status).toBe(400);
    await ctx.call(`/api/admin/crm/deals/${body.dealId}/stage`, { method: 'POST', headers: { ...asStaff(OWNER), ...json }, body: JSON.stringify({ stage: 'proposal_sent' }) });
    expect((await mark(true)).status).toBe(200);
    board = (await (await ctx.call('/api/admin/crm/board', { headers: asStaff(OWNER) })).json()) as any;
    expect(board.cards[0].proposalSentAt).toBeTruthy();
    let record = (await (await ctx.call(`/api/admin/crm/contacts/${body.organizationId}`, { headers: asStaff(OWNER) })).json()) as any;
    expect(record.deals[0].proposalSentAt).toBeTruthy();
    expect(record.timeline.some((t: any) => t.title === 'Proposal sent (marked by owner)')).toBe(true);
    expect((await mark(false)).status).toBe(200);
    record = (await (await ctx.call(`/api/admin/crm/contacts/${body.organizationId}`, { headers: asStaff(OWNER) })).json()) as any;
    expect(record.deals[0].proposalSentAt).toBeNull();
  });

  it('the owner saves a proposal value and link; they stay on the deal through Won; revenue adds up by month', async () => {
    const { body } = await addLead();
    const set = (b: unknown, who = OWNER) => ctx.call(`/api/admin/crm/deals/${body.dealId}/proposal`, {
      method: 'POST', headers: { ...asStaff(who), ...json }, body: JSON.stringify(b),
    });
    const stage = (st: string, extra = {}) => ctx.call(`/api/admin/crm/deals/${body.dealId}/stage`, {
      method: 'POST', headers: { ...asStaff(OWNER), ...json }, body: JSON.stringify({ stage: st, ...extra }),
    });
    const get = async (path: string) => (await (await ctx.call(`/api/admin/crm${path}`, { headers: asStaff(OWNER) })).json()) as any;
    expect((await set({ value: 4200 }, ASSISTANT)).status).toBe(403);
    expect((await set({ value: -1 })).status).toBe(400);
    expect((await set({ value: 100, url: 'http://not-secure.example' })).status).toBe(400);
    expect((await set({ value: 4200.5, url: 'https://drive.google.com/file/d/abc' })).status).toBe(200);
    let rec = await get(`/contacts/${body.organizationId}`);
    expect(rec.deals[0]).toMatchObject({ valueEstimate: 4200.5, proposalUrl: 'https://drive.google.com/file/d/abc' });
    expect(rec.timeline.some((t: any) => t.title === 'Proposal value: $4,200.50')).toBe(true);
    await stage('proposal_sent');
    let rev = await get('/revenue');
    expect(rev).toMatchObject({ openValue: 4200.5, openWithoutValue: 0, wonWithoutValue: 0, months: [] });
    await stage('won');
    expect((await get('/board')).cards[0]).toMatchObject({ stage: 'won', valueEstimate: 4200.5 });
    rev = await get('/revenue');
    expect(rev.openValue).toBe(0);
    expect(rev.months).toHaveLength(1);
    expect(rev.months[0]).toMatchObject({ wonCount: 1, wonValue: 4200.5, lostCount: 0 });
    rec = await get(`/contacts/${body.organizationId}`);
    expect(rec.deals[0].valueEstimate).toBe(4200.5); // the client keeps the contract value
    // a Lost deal stays on the board for 5 days (the setting), with its reason, then drops off
    await stage('lost', { lostReason: 'Budget or timing' });
    await pg.query(`update portal.crm_deals set lost_at = now()`);
    expect((await get('/board')).cards[0]).toMatchObject({ stage: 'lost', lostReason: 'Budget or timing' });
    expect((await set({ value: 1 })).status).toBe(400);
    await pg.query(`update portal.crm_deals set lost_at = now() - interval '6 days'`);
    expect((await get('/board')).cards).toHaveLength(0);
  });

  it('a lead is not a client: it is missing from the client list and cannot sign in', async () => {
    await addLead();
    const clients = (await (await ctx.call('/api/admin/clients', { headers: asStaff(OWNER) })).json()) as any;
    expect(clients.clients).toHaveLength(0);
    const people = await pg.query(`select count(*)::int as n from portal.people`);
    expect((people.rows[0] as any).n).toBe(0);
  });

  it('moving a stage is logged in the history and on the timeline; Won stamps the date', async () => {
    const { body } = await addLead();
    const dealId = body.dealId;
    for (const stage of ['contacted', 'won']) {
      const r = await ctx.call(`/api/admin/crm/deals/${dealId}/stage`, {
        method: 'POST', headers: { ...asStaff(OWNER), ...json }, body: JSON.stringify({ stage }),
      });
      expect(r.status).toBe(200);
    }
    const hist = await pg.query(`select from_stage, to_stage from portal.crm_deal_stage_history order by id`);
    expect(hist.rows).toEqual([
      { from_stage: null, to_stage: 'to_contact' },
      { from_stage: 'to_contact', to_stage: 'contacted' },
      { from_stage: 'contacted', to_stage: 'won' },
    ]);
    const deal = await pg.query(`select won_at from portal.crm_deals`);
    expect((deal.rows[0] as any).won_at).not.toBeNull();
    const record = (await (await ctx.call(`/api/admin/crm/contacts/${body.organizationId}`, { headers: asStaff(OWNER) })).json()) as any;
    expect(record.timeline[0].title).toBe('Stage: Contacted to Won');
  });

  it('Lost needs a reason, which shows on the record; leaving Lost clears it', async () => {
    const { body } = await addLead({ origin: 'outbound' });
    const move = (payload: unknown) => ctx.call(`/api/admin/crm/deals/${body.dealId}/stage`, {
      method: 'POST', headers: { ...asStaff(OWNER), ...json }, body: JSON.stringify(payload),
    });
    expect((await move({ stage: 'lost' })).status).toBe(400);
    expect((await move({ stage: 'lost', lostReason: '  ' })).status).toBe(400);
    expect((await move({ stage: 'lost', lostReason: 'Not a fit' })).status).toBe(200);
    let rec = (await (await ctx.call(`/api/admin/crm/contacts/${body.organizationId}`, { headers: asStaff(OWNER) })).json()) as any;
    expect(rec.organization.origin).toBe('outbound');
    expect(rec.deals[0]).toMatchObject({ stage: 'lost', lostReason: 'Not a fit' });
    expect(rec.timeline[0]).toMatchObject({ kind: 'stage_change', title: 'Stage: New to Lost', body: 'Reason: Not a fit' });
    expect((await move({ stage: 'nurture' })).status).toBe(200);
    rec = (await (await ctx.call(`/api/admin/crm/contacts/${body.organizationId}`, { headers: asStaff(OWNER) })).json()) as any;
    expect(rec.deals[0]).toMatchObject({ stage: 'nurture', lostReason: null });
  });

  it('Partner / referral is no longer a stage, and the origin must be inbound or outbound', async () => {
    const { body } = await addLead();
    const r = await ctx.call(`/api/admin/crm/deals/${body.dealId}/stage`, {
      method: 'POST', headers: { ...asStaff(OWNER), ...json }, body: JSON.stringify({ stage: 'partner_referral' }),
    });
    expect(r.status).toBe(400);
    await expect(pg.query(`update portal.crm_deals set stage = 'partner_referral'`)).rejects.toThrow();
    expect((await addLead({ organizationName: 'X', email: 'x@x.example', origin: 'sideways' })).res.status).toBe(400);
    const list = (await (await ctx.call('/api/admin/crm/contacts', { headers: asStaff(OWNER) })).json()) as any;
    expect(list.contacts[0].origin).toBeNull();
  });

  it('refuses an unknown stage and an empty note', async () => {
    const { body } = await addLead();
    const bad = await ctx.call(`/api/admin/crm/deals/${body.dealId}/stage`, {
      method: 'POST', headers: { ...asStaff(OWNER), ...json }, body: JSON.stringify({ stage: 'nope' }),
    });
    expect(bad.status).toBe(400);
    const note = await ctx.call(`/api/admin/crm/contacts/${body.organizationId}/notes`, {
      method: 'POST', headers: { ...asStaff(OWNER), ...json }, body: JSON.stringify({ body: '   ' }),
    });
    expect(note.status).toBe(400);
  });

  it('the owner can add a note and set a follow-up', async () => {
    const { body } = await addLead();
    const n = await ctx.call(`/api/admin/crm/contacts/${body.organizationId}/notes`, {
      method: 'POST', headers: { ...asStaff(OWNER), ...json }, body: JSON.stringify({ body: 'Referred by a past client' }),
    });
    expect(n.status).toBe(200);
    const f = await ctx.call(`/api/admin/crm/deals/${body.dealId}/follow-up`, {
      method: 'POST', headers: { ...asStaff(OWNER), ...json }, body: JSON.stringify({ followUpOn: '2026-11-26', nextStep: 'Call' }),
    });
    expect(f.status).toBe(200);
    const record = (await (await ctx.call(`/api/admin/crm/contacts/${body.organizationId}`, { headers: asStaff(OWNER) })).json()) as any;
    expect(record.deals[0]).toMatchObject({ followUpOn: '2026-11-26', nextStep: 'Call' });
    expect(record.timeline[0]).toMatchObject({ kind: 'note', body: 'Referred by a past client' });
  });
});

describe('who may do what', () => {
  it('the assistant can read everything but every change is refused (403)', async () => {
    const { body } = await addLead();
    for (const path of ['/board', '/contacts', `/contacts/${body.organizationId}`]) {
      const r = await ctx.call(`/api/admin/crm${path}`, { headers: asStaff(ASSISTANT) });
      expect(r.status, path).toBe(200);
    }
    const writes: [string, unknown][] = [
      ['/leads', lead()],
      [`/deals/${body.dealId}/stage`, { stage: 'won' }],
      [`/deals/${body.dealId}/follow-up`, { followUpOn: '2026-11-30' }],
      [`/contacts/${body.organizationId}/notes`, { body: 'hello' }],
    ];
    for (const [path, payload] of writes) {
      const r = await ctx.call(`/api/admin/crm${path}`, { method: 'POST', headers: { ...asStaff(ASSISTANT), ...json }, body: JSON.stringify(payload) });
      expect(r.status, path).toBe(403);
    }
    const n = await pg.query(`select count(*)::int as n from portal.crm_timeline`);
    expect((n.rows[0] as any).n).toBe(1); // only "Lead created"
  });

  it('the database refuses a change from a non-owner even if the API let it through', async () => {
    const db = new PgDb(pg);
    await expect(db.rpc('crm_create_lead', { adminId: ASSISTANT_ID, ...lead() })).rejects.toMatchObject({ reason: 'not_owner' });
    await expect(db.rpc('crm_create_lead', { adminId: null, ...lead() })).rejects.toMatchObject({ reason: 'not_owner' });
  });

  it('clients get 403 on every CRM route, and staff without the second step too', async () => {
    ctx.directory.people.push({ id: 'p1', organizationId: 'o1', authUserId: `user-${CLIENT}`, email: CLIENT, displayName: 'Dana' });
    for (const path of ['/board', '/contacts']) {
      expect((await ctx.call(`/api/admin/crm${path}`, { headers: asStaff(CLIENT) })).status, path).toBe(403);
      expect((await ctx.call(`/api/admin/crm${path}`, { headers: asStaff(OWNER, 'aal1') })).status, path).toBe(403);
      expect((await ctx.call(`/api/admin/crm${path}`)).status, path).toBe(401);
    }
  });

  it('keeps the new tables locked: row-level security on and no public function access', async () => {
    const rls = await pg.query<{ relname: string; relrowsecurity: boolean }>(
      `select relname, relrowsecurity from pg_class
        where relname in ('crm_contacts','crm_deals','crm_deal_stage_history','crm_timeline')`,
    );
    expect(rls.rows).toHaveLength(4);
    expect(rls.rows.every((r) => r.relrowsecurity)).toBe(true);
    await addLead();
    await expect(pg.query(`update portal.crm_timeline set title = 'x'`)).rejects.toThrow(/append_only/);
  });

  it('GET /me tells the screens whether staff is owner or assistant', async () => {
    const me = async (e: string) => (await (await ctx.call('/api/me', { headers: asStaff(e) })).json()) as any;
    expect((await me(OWNER)).staffRole).toBe('owner');
    expect((await me(ASSISTANT)).staffRole).toBe('assistant');
  });
});

describe('Invite to portal', () => {
  async function inviteBody(send: boolean, overrides: Record<string, unknown> = {}) {
    const t = (await (await ctx.call('/api/admin/templates/default', { headers: asStaff(OWNER) })).json()) as any;
    t.items = t.items.filter((i: any) => !i.startsOff);
    return {
      organization: { name: 'Youth camp nonprofit', peopleLimit: 3 },
      project: { name: 'Staff training course' },
      contacts: [{ displayName: 'Jordan P.', email: 'jordan@camp.example' }],
      approverIndex: 0,
      links: {},
      steps: t.items,
      send,
      ...overrides,
    };
  }
  const invite = (orgId: string, payload: unknown, who = OWNER) =>
    ctx.call(`/api/admin/crm/contacts/${orgId}/invite`, {
      method: 'POST', headers: { ...asStaff(who), ...json }, body: JSON.stringify(payload),
    });

  it('a draft makes the lead a client, wins the deal and gives no one access yet', async () => {
    const { body } = await addLead();
    const r = await invite(body.organizationId, await inviteBody(false));
    expect(r.status).toBe(201);
    expect(((await r.json()) as any).status).toBe('draft');

    const org = await pg.query(`select lifecycle, status from portal.organizations where id = $1`, [body.organizationId]);
    expect(org.rows[0]).toMatchObject({ lifecycle: 'client', status: 'draft' });
    const deal = await pg.query(`select stage, won_at from portal.crm_deals`);
    expect((deal.rows[0] as any).stage).toBe('won');
    expect((deal.rows[0] as any).won_at).not.toBeNull();
    const people = await pg.query(`select invited_at from portal.people`);
    expect(people.rows).toEqual([{ invited_at: null }]);
    expect(ctx.mailer && (ctx.mailer as any).sent).toHaveLength(0);

    const record = (await (await ctx.call(`/api/admin/crm/contacts/${body.organizationId}`, { headers: asStaff(OWNER) })).json()) as any;
    expect(record.organization.lifecycle).toBe('client');
    expect(record.timeline[0].kind).toBe('invited');
  });

  it('with send, the welcome email goes out and the client becomes active', async () => {
    const { body } = await addLead();
    const r = await invite(body.organizationId, await inviteBody(true));
    const out = (await r.json()) as any;
    expect(out.status).toBe('active');
    expect(out.invitations[0].result).toBe('sent');
    expect((ctx.mailer as any).sent).toHaveLength(1);
    const clients = (await (await ctx.call('/api/admin/clients', { headers: asStaff(OWNER) })).json()) as any;
    expect(clients.clients).toHaveLength(1);
  });

  it('refuses the assistant, a client that is not a lead, and an email already in use', async () => {
    const { body } = await addLead();
    expect((await invite(body.organizationId, await inviteBody(false), ASSISTANT)).status).toBe(403);
    expect((await invite(body.organizationId, await inviteBody(false))).status).toBe(201);
    expect((await invite(body.organizationId, await inviteBody(false))).status).toBe(409); // no longer a lead

    const other = await addLead({ organizationName: 'Second camp' });
    const dup = await invite(other.body.organizationId, await inviteBody(false));
    expect(dup.status).toBe(409); // jordan@camp.example is taken by the first client
    const org = await pg.query(`select lifecycle from portal.organizations where id = $1`, [other.body.organizationId]);
    expect((org.rows[0] as any).lifecycle).toBe('lead'); // the failed attempt left nothing behind
  });
});

describe('Today and tasks', () => {
  const post = (path: string, payload: unknown, who = OWNER) =>
    ctx.call(`/api/admin/crm${path}`, { method: 'POST', headers: { ...asStaff(who), ...json }, body: JSON.stringify(payload) });
  const today = async (who = OWNER) =>
    (await (await ctx.call('/api/admin/crm/today', { headers: asStaff(who) })).json()) as any;

  it('lists follow-ups from open deals and the owner can add and finish tasks', async () => {
    const { body } = await addLead({ followUpOn: '2026-11-25' });
    await post('/tasks', { title: 'Send the proposal', dueOn: '2026-11-24', organizationId: body.organizationId });
    await post('/tasks', { title: 'Renew the domain' });
    let t = await today();
    expect(t.followUps).toHaveLength(1);
    expect(t.followUps[0]).toMatchObject({ organizationName: 'Youth camp nonprofit', followUpOn: '2026-11-25' });
    expect(t.tasks.map((x: any) => x.title)).toEqual(['Send the proposal', 'Renew the domain']); // dated first
    expect(t.tasks[0]).toMatchObject({ organizationName: 'Youth camp nonprofit', done: false });

    const done = await post(`/tasks/${t.tasks[0].id}/done`, { done: true });
    expect(done.status).toBe(200);
    t = await today();
    expect(t.tasks.find((x: any) => x.title === 'Send the proposal').done).toBe(true);
    await post(`/tasks/${t.tasks[1].id}/done`, { done: false });
  });

  it('won deals drop out of follow-ups; the assistant reads but cannot change', async () => {
    const { body } = await addLead({ followUpOn: '2026-11-25' });
    await post(`/deals/${body.dealId}/stage`, { stage: 'won' });
    expect((await today()).followUps).toHaveLength(0);
    expect((await today(ASSISTANT)).tasks).toEqual([]);
    expect((await post('/tasks', { title: 'x' }, ASSISTANT)).status).toBe(403);
    expect((await post('/tasks', { title: '   ' })).status).toBe(400);
    expect((await post('/tasks', { title: 'x', organizationId: '99999999-9999-4999-8999-999999999999' })).status).toBe(404);
  });
});

describe('Funnel and tracked links', () => {
  const post = (path: string, payload: unknown, who = OWNER) =>
    ctx.call(`/api/admin/crm${path}`, { method: 'POST', headers: { ...asStaff(who), ...json }, body: JSON.stringify(payload) });
  const funnel = async (who = OWNER) =>
    (await (await ctx.call('/api/admin/crm/funnel', { headers: asStaff(who) })).json()) as any;

  it('counts deals by source and stage', async () => {
    const a = await addLead({ source: 'Website form' });
    await addLead({ organizationName: 'Second', email: 'b@b.example', source: 'Website form' });
    await addLead({ organizationName: 'Third', email: 'c@c.example', source: null });
    await post(`/deals/${a.body.dealId}/proposal`, { value: 3000 });
    await post(`/deals/${a.body.dealId}/stage`, { stage: 'won' });
    const f = await funnel();
    const web = f.sources.find((s: any) => s.source === 'Website form');
    expect(web).toMatchObject({ lead: 1, opportunity: 0, client: 1, closed: 0, total: 2, clientValue: 3000 });
    expect(f.sources.find((s: any) => s.source === 'No source').clientValue).toBe(0);
    expect(f.origins.reduce((n: number, o: any) => n + o.clientValue, 0)).toBe(3000);
    expect(f.sources.find((s: any) => s.source === 'No source')).toMatchObject({ lead: 1, total: 1 });
  });

  it('groups stages as Lead, Opportunity, Client and Closed, and splits by who reached out first', async () => {
    const a = await addLead({ origin: 'inbound' });
    const b = await addLead({ organizationName: 'Second', email: 'b@b.example', origin: 'outbound' });
    const c = await addLead({ organizationName: 'Third', email: 'c@c.example', origin: 'outbound' });
    await addLead({ organizationName: 'Fourth', email: 'd@d.example' });
    await post(`/deals/${a.body.dealId}/stage`, { stage: 'in_conversation' });
    await post(`/deals/${b.body.dealId}/stage`, { stage: 'proposal_sent' });
    await post(`/deals/${c.body.dealId}/stage`, { stage: 'lost', lostReason: 'Not a fit' });
    const f = await funnel();
    const by = (o: string) => f.origins.find((r: any) => r.origin === o);
    expect(by('inbound')).toMatchObject({ lead: 0, opportunity: 1, total: 1 });
    expect(by('outbound')).toMatchObject({ opportunity: 1, closed: 1, total: 2 });
    expect(by('unknown')).toMatchObject({ lead: 1, total: 1 });
  });

  it('counts Nurture as Later, not as Lost', async () => {
    const a = await addLead({ source: 'Event' });
    const b = await addLead({ organizationName: 'Second', email: 'b@b.example', source: 'Event' });
    await post(`/deals/${a.body.dealId}/stage`, { stage: 'nurture' });
    await post(`/deals/${b.body.dealId}/stage`, { stage: 'lost', lostReason: 'Not a fit' });
    const f = await funnel();
    expect(f.sources.find((s: any) => s.source === 'Event')).toMatchObject({ lead: 0, later: 1, closed: 1, total: 2 });
  });

  it('filters the funnel by the month a deal was created, in Eastern time', async () => {
    const a = await addLead({ source: 'Event' });
    const b = await addLead({ organizationName: 'Second', email: 'b@b.example', source: 'Event' });
    await addLead({ organizationName: 'Third', email: 'c@c.example', source: 'Event' });
    await post('/links', { label: 'Event' });
    // One contact in November 2026, one in December 2025 (11:30 pm Eastern on the 31st); the third stays "now".
    const move = async (id: string, when: string) => {
      await pg.query(`update portal.crm_deals set created_at = $2 where id = $1`, [id, when]);
      await pg.query(`update portal.organizations set created_at = $2 where id = (select organization_id from portal.crm_deals where id = $1)`, [id, when]);
    };
    await move(a.body.dealId, '2026-11-15T15:00:00Z');
    await move(b.body.dealId, '2025-12-31T23:30:00-05:00');
    const at = async (q: string) =>
      (await (await ctx.call(`/api/admin/crm/funnel${q}`, { headers: asStaff(OWNER) })).json()) as any;
    const total = (f: any) => f.sources.reduce((n: number, r: any) => n + r.total, 0);
    expect(total(await at(''))).toBe(3);
    expect(total(await at('?year=2026&month=11'))).toBe(1);
    expect(total(await at('?year=2025&month=12'))).toBe(1); // 11:30 pm Eastern on 31 Dec is still December
    expect(total(await at('?year=2025'))).toBe(1);
    expect(total(await at('?year=2026'))).toBe(2);
    expect(total(await at('?month=11'))).toBe(1);
    expect((await at('?year=2024')).sources).toEqual([]);
    const cells = (await at('?year=2026&month=11')).cells;
    expect(cells).toEqual([expect.objectContaining({ source: 'Event', stage: 'to_contact', count: 1 })]);
    expect((await at('?year=2026')).monthly.map((m: any) => m.count).reduce((n: number, x: number) => n + x, 0)).toBe(2);
    expect((await at('?year=2026&month=11')).links[0].leads).toBe(1);
    expect((await ctx.call('/api/admin/crm/funnel?year=abc', { headers: asStaff(OWNER) })).status).toBe(400);
    expect((await ctx.call('/api/admin/crm/funnel?month=13', { headers: asStaff(OWNER) })).status).toBe(400);
  });

  it('the owner makes a tracked link; its lead count follows the label', async () => {
    const r = await post('/links', { label: 'LinkedIn post: accessibility!' });
    expect(r.status).toBe(201);
    expect(((await r.json()) as any).slug).toBe('linkedin-post-accessibility');
    await addLead({ source: 'LinkedIn post: accessibility!' });
    const f = await funnel(ASSISTANT);
    expect(f.links[0]).toMatchObject({ slug: 'linkedin-post-accessibility', leads: 1 });
  });

  it('refuses a duplicate link, an empty label and the assistant', async () => {
    expect((await post('/links', { label: 'Event flyer' })).status).toBe(201);
    expect((await post('/links', { label: 'event  FLYER' })).status).toBe(409);
    expect((await post('/links', { label: '!!!' })).status).toBe(400);
    expect((await post('/links', { label: 'Other' }, ASSISTANT)).status).toBe(403);
  });
});

describe('CRM and portal as one record', () => {
  async function invitedClient(send = true) {
    const { body } = await addLead();
    const t = (await (await ctx.call('/api/admin/templates/default', { headers: asStaff(OWNER) })).json()) as any;
    t.items = t.items.filter((i: any) => !i.startsOff);
    const r = await ctx.call(`/api/admin/crm/contacts/${body.organizationId}/invite`, {
      method: 'POST', headers: { ...asStaff(OWNER), ...json },
      body: JSON.stringify({
        organization: { name: 'Youth camp nonprofit', peopleLimit: 3 },
        project: { name: 'Staff training course' },
        contacts: [{ displayName: 'Jordan P.', email: 'jordan@camp.example' }],
        approverIndex: 0, links: {}, steps: t.items, send,
      }),
    });
    expect(r.status).toBe(201);
    return body.organizationId as string;
  }
  const record = async (orgId: string, who = OWNER) =>
    (await (await ctx.call(`/api/admin/crm/contacts/${orgId}`, { headers: asStaff(who) })).json()) as any;

  it('the main contact is chosen with a tick, never assumed', async () => {
    const { body } = await addLead(); // the person who reached out starts as main
    const org = body.organizationId as string;
    const people = (path = '') => (payload: unknown) =>
      ctx.call(`/api/admin/crm/contacts/${org}/people${path}`, { method: 'POST', headers: { ...asStaff(OWNER), ...json }, body: JSON.stringify(payload) });
    const mains = async () => (await record(org)).contacts.filter((c: any) => c.isMain).map((c: any) => c.name);
    const listName = async () =>
      ((await (await ctx.call('/api/admin/crm/contacts', { headers: asStaff(OWNER) })).json()) as any).contacts.find((x: any) => x.organizationId === org).contactName;

    expect((await people()({ name: 'Sam Added', email: 'sam@camp.example' })).status).toBe(200);
    expect(await mains()).toEqual(['Jordan P.']); // adding someone does not change it

    expect((await people()({ name: 'Riley Main', email: 'riley@camp.example', isMain: true })).status).toBe(200);
    expect(await mains()).toEqual(['Riley Main']); // one main: the tick moves it

    const riley = (await record(org)).contacts.find((c: any) => c.name === 'Riley Main');
    const sam = (await record(org)).contacts.find((c: any) => c.name === 'Sam Added');
    await people(`/${sam.id}`)({ name: 'Sam Added', email: 'sam@camp.example', title: 'Director' }); // isMain left out: unchanged
    expect(await mains()).toEqual(['Riley Main']);
    await people(`/${sam.id}`)({ name: 'Sam Added', email: 'sam@camp.example', isMain: true });
    expect(await mains()).toEqual(['Sam Added']);
    await people(`/${sam.id}`)({ name: 'Sam Added', email: 'sam@camp.example', isMain: false });
    expect(await mains()).toEqual([]);
    expect(await listName()).toBeNull(); // the list does not guess one

    await people(`/${riley.id}`)({ name: 'Riley Main', email: 'riley@camp.example', isMain: true });
    await people(`/${riley.id}/remove`)({});
    expect(await mains()).toEqual([]); // removing the main contact promotes no one
  });

  it('people: email is required, and either tab edits the same person', async () => {
    const orgId = await invitedClient();
    const post = (path: string, payload: unknown) =>
      ctx.call(`/api/admin/crm/contacts/${orgId}${path}`, { method: 'POST', headers: { ...asStaff(OWNER), ...json }, body: JSON.stringify(payload) });
    expect((await post('/people', { name: 'No Email' })).status).toBe(400);

    // From the Client portal tab: rename Jordan and give a role and phone; the sales contact follows.
    const portalPerson = (await pg.query<{ id: string }>(`select id from portal.people where organization_id = $1`, [orgId])).rows[0]!;
    expect((await post(`/portal-people/${portalPerson.id}`, { name: 'Jordan Park', title: 'Director', phone: '555-0101', isMain: true })).status).toBe(200);
    let r = await record(orgId);
    expect(r.portal.people[0].name).toBe('Jordan Park');
    const jordan = r.contacts.find((c: any) => c.email === 'jordan@camp.example');
    expect(jordan).toMatchObject({ name: 'Jordan Park', title: 'Director', phone: '555-0101', isMain: true });
    expect(r.contacts.filter((c: any) => c.isMain)).toHaveLength(1);

    // From the Sales tab: a rename reaches the portal; the sign-in email cannot change here.
    expect((await post(`/people/${jordan.id}`, { name: 'Jordan P. Park', email: 'jordan@camp.example' })).status).toBe(200);
    r = await record(orgId);
    expect(r.portal.people[0].name).toBe('Jordan P. Park');
    const moved = await post(`/people/${jordan.id}`, { name: 'Jordan', email: 'other@camp.example' });
    expect(moved.status).toBe(409);
    expect(((await moved.json()) as any).error).toBe('portal_email');
  });

  it('a lead has no portal side; a client shows project progress, people and portal activity', async () => {
    const { body } = await addLead();
    const asLead = await record(body.organizationId);
    expect(asLead.portal).toBeNull();
    expect(asLead.portalActivity).toEqual([]);

    const orgId = await invitedClient();
    const person = (await pg.query<{ id: string }>(`select id from portal.people where organization_id = $1`, [orgId])).rows[0]!;
    await pg.query(`insert into portal.sign_in_log (person_id, organization_id, event) values ($1, $2, 'signed_in')`, [person.id, orgId]);
    await pg.query(`insert into portal.sign_in_log (person_id, organization_id, event) values ($1, $2, 'signed_in')`, [person.id, orgId]);

    const r = await record(orgId);
    expect(r.portal).toMatchObject({ projectName: 'Staff training course' });
    expect(r.portal.stepsTotal).toBeGreaterThan(r.portal.stepsDone);
    expect(r.portal.people).toHaveLength(1);
    expect(r.portal.people[0]).toMatchObject({ name: 'Jordan P.', email: 'jordan@camp.example' });
    expect(r.portal.people[0].invitedAt).not.toBeNull();
    expect(r.portal.people[0].lastSignInAt).not.toBeNull();
    const events = r.portalActivity.map((a: any) => a.event);
    expect(events.filter((e: string) => e === 'first_sign_in')).toHaveLength(1); // only the first one
    expect(events).not.toContain('lead_invited'); // already on the sales timeline
    // the assistant reads the same record
    expect((await record(orgId, ASSISTANT)).portal.people).toHaveLength(1);
  });

  it('the pipeline and the contacts list show the stage the client sees, read live from the portal', async () => {
    const { body: leadOnly } = await addLead({ organizationName: 'Still a lead', email: 'lead@lead.example' });
    const orgId = await invitedClient();
    const board = async (who = OWNER) =>
      (await (await ctx.call('/api/admin/crm/board', { headers: asStaff(who) })).json()) as any;
    const contacts = async () =>
      (await (await ctx.call('/api/admin/crm/contacts', { headers: asStaff(OWNER) })).json()) as any;
    const card = (b: any, id: string) => b.cards.find((x: any) => x.organizationId === id);

    let b = await board();
    expect(card(b, leadOnly.organizationId).portalStage).toBeNull();
    const open = (await pg.query<{ n: number }>(
      `select count(*)::int as n from portal.steps s join portal.projects p on p.id = s.project_id
        where p.organization_id = $1 and s.status = 'open'`, [orgId])).rows[0]!.n;
    expect(card(b, orgId).portalStage).toMatchObject({ status: 'active', phase: 'onboarding', openSteps: open });
    expect(['client', 'owner']).toContain(card(b, orgId).portalStage.waitingOn);
    const row = (await contacts()).contacts.find((x: any) => x.organizationId === orgId);
    expect(row.portalStage).toEqual(card(b, orgId).portalStage);

    // a change on the portal side shows on the hub at once (no copy is kept)
    await pg.query(`update portal.steps set status = 'done', completed_at = now(), completed_by_admin = $2
                     where project_id in (select id from portal.projects where organization_id = $1)`, [orgId, OWNER_ID]);
    await pg.query(`update portal.projects set phase = 'project' where organization_id = $1`, [orgId]);
    b = await board(ASSISTANT); // the assistant reads the same
    expect(card(b, orgId).portalStage).toMatchObject({ phase: 'project', openSteps: 0, waitingOn: null });
  });

  it('archiving makes a Past client that stays in Contacts; restoring makes a Client again', async () => {
    const orgId = await invitedClient(false);
    const archive = (archived: boolean, who = OWNER) =>
      ctx.call(`/api/admin/clients/${orgId}/archive`, {
        method: 'POST', headers: { ...asStaff(who), ...json }, body: JSON.stringify({ archived }),
      });
    expect((await archive(true, ASSISTANT)).status).toBe(403);
    expect((await archive(true)).status).toBe(200);
    let list = (await (await ctx.call('/api/admin/crm/contacts', { headers: asStaff(OWNER) })).json()) as any;
    expect(list.contacts.find((x: any) => x.organizationId === orgId).lifecycle).toBe('past_client');
    expect((await record(orgId)).organization.archivedAt).not.toBeNull();
    expect((await record(orgId)).portalActivity[0].event).toBe('client_archived');

    expect((await archive(false)).status).toBe(200);
    list = (await (await ctx.call('/api/admin/crm/contacts', { headers: asStaff(OWNER) })).json()) as any;
    expect(list.contacts.find((x: any) => x.organizationId === orgId).lifecycle).toBe('client');
  });

  it('the database refuses an archive by the assistant even if the API let it through', async () => {
    const orgId = await invitedClient(false);
    await expect(pg.query(`select portal.admin_set_client_archived($1::jsonb)`, [
      JSON.stringify({ adminId: ASSISTANT_ID, organizationId: orgId, archived: true }),
    ])).rejects.toThrow(/not_owner/);
  });

  it('Today lists client steps waiting on the owner, not those of archived clients', async () => {
    const orgId = await invitedClient(false);
    const step = (await pg.query<{ id: string; title: string }>(
      `select s.id, s.title from portal.steps s join portal.projects p on p.id = s.project_id
        where p.organization_id = $1 and s.status = 'open' order by s.sort_order desc limit 1`, [orgId])).rows[0]!;
    await pg.query(`update portal.steps set for_whom = 'owner', unlocks_after_step_id = null where id = $1`, [step.id]);
    const today = async () => (await (await ctx.call('/api/admin/crm/today', { headers: asStaff(OWNER) })).json()) as any;
    let t = await today();
    expect(t.clientSteps.map((x: any) => x.stepId)).toContain(step.id);
    expect(t.clientSteps.find((x: any) => x.stepId === step.id)).toMatchObject({ organizationName: 'Youth camp nonprofit', reason: 'owner_step' });
    await pg.query(`update portal.organizations set archived_at = now(), lifecycle = 'past_client' where id = $1`, [orgId]);
    t = await today();
    expect(t.clientSteps).toEqual([]);
  });

  it('Today says what the owner has to do: add the link, list the documents, or confirm', async () => {
    const orgId = await invitedClient(false);
    const rows = (await pg.query<{ id: string; type: string }>(
      `select s.id, s.type from portal.steps s join portal.projects p on p.id = s.project_id
        where p.organization_id = $1 and s.status = 'open' and s.for_whom <> 'owner' and s.type in ('external_link', 'upload_request')`, [orgId])).rows;
    const link = rows.find((r) => r.type === 'external_link')!;
    const upload = rows.find((r) => r.type === 'upload_request')!;
    await pg.query(`update portal.steps set unlocks_after_step_id = null where id = any($1::uuid[])`, [[link.id, upload.id]]);
    await pg.query(`update portal.steps set link = null, client_opened_at = null where id = $1`, [link.id]);
    const today = async () => (await (await ctx.call('/api/admin/crm/today', { headers: asStaff(OWNER) })).json()) as any;
    const reason = async (id: string) => (await today()).clientSteps.find((x: any) => x.stepId === id)?.reason;
    expect(await reason(link.id)).toBe('add_link');
    expect(await reason(upload.id)).toBe('list_documents');
    await pg.query(`update portal.steps set link = 'https://example.com/pay', client_opened_at = null where id = $1`, [link.id]);
    expect(await reason(link.id)).toBeUndefined();
    await pg.query(`update portal.steps set client_opened_at = now() where id = $1`, [link.id]);
    expect(await reason(link.id)).toBe('confirm_done');
  });

  it('Preview client view returns Home and Getting started for one of the client\'s people', async () => {
    const orgId = await invitedClient();
    const res = await ctx.call(`/api/admin/clients/${orgId}/preview`, { headers: asStaff(ASSISTANT) });
    expect(res.status).toBe(200);
    const p = (await res.json()) as any;
    expect(p.organizationName).toBe('Youth camp nonprofit');
    expect(p.people).toHaveLength(1);
    expect(p.personId).toBe(p.people[0].id);
    expect(p.overview.stepsTotal).toBeGreaterThan(0);
    expect(p.steps.steps.length).toBe(p.overview.stepsTotal);

    // a person of another client is refused
    const other = await pg.query<{ id: string }>(
      `insert into portal.organizations (name) values ('Other') returning id`);
    const stranger = await pg.query<{ id: string }>(
      `insert into portal.people (organization_id, email) values ($1, 'x@other.example') returning id`, [other.rows[0]!.id]);
    const refused = await ctx.call(`/api/admin/clients/${orgId}/preview?personId=${stranger.rows[0]!.id}`, { headers: asStaff(OWNER) });
    expect(refused.status).toBe(404);
    // clients can't open it
    expect((await ctx.call(`/api/admin/clients/${orgId}/preview`, { headers: { Cookie: `trts_session=tok:user-${CLIENT}:aal1` } })).status).toBeGreaterThanOrEqual(401);
  });
});

describe('Settings: team and roles', () => {
  const post = (path: string, payload: unknown, who = OWNER) =>
    ctx.call(`/api/admin${path}`, { method: 'POST', headers: { ...asStaff(who), ...json }, body: JSON.stringify(payload) });
  const list = async (who = OWNER) => (await (await ctx.call('/api/admin/staff', { headers: asStaff(who) })).json()) as any;

  it('both roles see the team; the owner is first and marked as you', async () => {
    const o = await list();
    expect(o.staff.map((s: any) => [s.email, s.role, s.you])).toEqual([
      [OWNER, 'owner', true], [ASSISTANT, 'assistant', false],
    ]);
    expect((await list(ASSISTANT)).staff.find((s: any) => s.you).role).toBe('assistant');
  });

  it('the owner adds and removes an assistant with the authenticator code; the assistant cannot', async () => {
    expect((await post('/staff', { email: 'helper@trts.example', totpCode: '123456' }, ASSISTANT)).status).toBe(403);
    expect((await post('/staff', { email: 'helper@trts.example', totpCode: '000000' })).status).toBe(401);
    const added = await post('/staff', { email: 'Helper@TRTS.example', totpCode: '123456' });
    expect(added.status).toBe(201);
    const id = ((await added.json()) as any).id;
    expect((await list()).staff.find((s: any) => s.id === id)).toMatchObject({ email: 'helper@trts.example', role: 'assistant', active: true, hasSignedIn: false });
    expect((await post('/staff', { email: 'helper@trts.example', totpCode: '123456' })).status).toBe(409);

    expect((await post(`/staff/${id}/remove`, { totpCode: '123456' }, ASSISTANT)).status).toBe(403);
    expect((await post(`/staff/${id}/remove`, { totpCode: '123456' })).status).toBe(200);
    expect((await list()).staff.find((s: any) => s.id === id).active).toBe(false);
    // adding the same email again gives access back on the same row
    const again = await post('/staff', { email: 'helper@trts.example', totpCode: '123456' });
    expect(((await again.json()) as any).id).toBe(id);
  });

  it('refuses removing the owner and an email that belongs to a client', async () => {
    expect((await post(`/staff/${OWNER_ID}/remove`, { totpCode: '123456' })).status).toBe(403);
    const org = await pg.query<{ id: string }>(`insert into portal.organizations (name) values ('Harbor') returning id`);
    await pg.query(`insert into portal.people (organization_id, email) values ($1, $2)`, [org.rows[0]!.id, CLIENT]);
    expect((await post('/staff', { email: CLIENT, totpCode: '123456' })).status).toBe(409);
  });
});

describe('Portal events on the timeline', () => {
  it('include client actions such as a step skipped or a document received', async () => {
    const r = await pg.query<{ ok: boolean }>(
      `select portal.crm_portal_event('step_skipped') and portal.crm_portal_event('item_received')
          and not portal.crm_portal_event('crm_note_added') as ok`);
    expect(r.rows[0]!.ok).toBe(true);
  });
});

describe('Contacts: duplicate warning through the API', () => {
  const post = (path: string, b: unknown, who = OWNER) =>
    ctx.call(`/api/admin/crm${path}`, { method: 'POST', headers: { ...asStaff(who), ...json }, body: JSON.stringify(b) });

  it('warns on a duplicate (200, nothing written) and Create anyway adds it (201)', async () => {
    await addLead();
    const warn = await post('/leads', lead());
    expect(warn.status).toBe(200);
    const w = (await warn.json()) as any;
    expect(w.created).toBe(false);
    expect(w.duplicates[0].reasons).toContain('same_email');
    const again = await post('/leads', { ...lead(), force: true });
    expect(again.status).toBe(201);
  });

  it('a pipeline stage move shows on the contact record', async () => {
    const { body } = await addLead();
    await post(`/deals/${body.dealId}/stage`, { stage: 'in_conversation' });
    const rec = (await (await ctx.call(`/api/admin/crm/contacts/${body.organizationId}`, { headers: asStaff(OWNER) })).json()) as any;
    expect(rec.deals[0].stage).toBe('in_conversation');
  });
});
