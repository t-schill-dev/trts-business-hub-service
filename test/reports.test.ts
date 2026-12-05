import { PGlite } from '@electric-sql/pglite';
import { beforeEach, describe, expect, it } from 'vitest';
import { setup } from './helpers';
import { freshDatabase, PgDb } from './pgDb';
import { parseCsvForTest } from './csvRead';

// Reports (migration 0063): owner only, CSV, logged, no private notes, formula guard, 10,000 row cap.
const OWNER = '00000000-0000-4000-8000-000000000001';
const ASSISTANT = '00000000-0000-4000-8000-000000000002';
const owner = 'owner@trts.example';
const assistant = 'assistant@trts.example';
const as = (email: string, aal = 'aal2') => ({ Cookie: `trts_session=tok:user-${email}:${aal}` });
const NOW = '2026-12-08T15:00:00Z';
let pg: PGlite;
let db: PgDb;
let ctx: ReturnType<typeof setup>;
const get = (name: string, qs = '', who = owner) => ctx.call(`/api/admin/reports/${name}.csv${qs}`, { headers: as(who) });
const q = async (name: string, qs = '') => parseCsvForTest(await (await get(name, qs)).text());

async function org(name: string, lifecycle = 'lead', extra = '') {
  return (await pg.query<{ id: string }>(`insert into portal.organizations (name, lifecycle, people_limit, source, tags ${extra ? ', ' + extra.split('|')[0] : ''}) values ($1, $2, 3, 'Referral', array['RFP'] ${extra ? ', ' + extra.split('|')[1] : ''}) returning id`, [name, lifecycle])).rows[0]!.id;
}

beforeEach(async () => {
  pg = await freshDatabase();
  db = new PgDb(pg);
  await pg.query(`insert into portal.admins (id, email, role) values ($1, $2, 'owner'), ($3, $4, 'assistant')`, [OWNER, owner, ASSISTANT, assistant]);
  ctx = setup({ db });
  ctx.directory.admins.push({ id: OWNER, authUserId: `user-${owner}`, email: owner, role: 'owner' }, { id: ASSISTANT, authUserId: `user-${assistant}`, email: assistant, role: 'assistant' });
  ctx.auth.verifiedFactors.set(`user-${owner}`, 'f1');
  ctx.auth.verifiedFactors.set(`user-${assistant}`, 'f2');
});

describe('access', () => {
  it('the owner downloads; the assistant, a one-step session, an unknown name and a bad date are refused', async () => {
    const ok = await get('pipeline');
    expect(ok.status).toBe(200);
    expect(ok.headers.get('Content-Type')).toContain('text/csv');
    expect(ok.headers.get('Content-Disposition')).toMatch(/^attachment; filename="trts-pipeline-\d{4}-\d{2}-\d{2}\.csv"$/);
    expect((await get('pipeline', '', assistant)).status).toBe(403);
    expect((await ctx.call('/api/admin/reports/pipeline.csv', { headers: as(owner, 'aal1') })).status).toBe(403);
    expect((await ctx.call('/api/admin/reports/pipeline.csv')).status).toBe(401);
    expect((await get('nothing')).status).toBe(404);
    expect((await get('pipeline', '?from=yesterday')).status).toBe(400);
    expect((await get('pipeline', '?from=2026-12-09&to=2026-12-01')).status).toBe(400);
  });
  it('every download is logged with the report name and the row count, and nothing else', async () => {
    await get('contacts');
    const r = (await pg.query<any>(`select actor_admin_id, details from portal.activity_log where event = 'report_exported'`)).rows;
    expect(r).toEqual([{ actor_admin_id: OWNER, details: { report: 'contacts', rows: 0 } }]);
  });
  it('the database function checks the owner itself', async () => {
    await expect(db.rpc('admin_report', { adminId: ASSISTANT, name: 'clients', now: NOW })).rejects.toMatchObject({ reason: 'not_owner' });
  });
});

describe('the ten reports', () => {
  it('every report has its header and runs on an empty database', async () => {
    const heads: Record<string, string> = {
      clients: 'Client', pipeline: 'Organization', closed_deals: 'Organization', projects: 'Client', invoices: 'Client', contacts: 'Name',
      revenue_by_month: 'Month', source_performance: 'Source', quiet_leads: 'Organization', overdue_late: 'Kind',
    };
    for (const [name, first] of Object.entries(heads)) {
      const rows = await q(name);
      expect(rows[0]![0], name).toBe(first);
    }
  });

  it('pipeline lists open deals only, with stage label, tags and the do-not-contact flag', async () => {
    const a = await org('ZZ Test Open');
    const b = await org('ZZ Test Closed');
    await db.rpc('crm_add_to_pipeline', { adminId: OWNER, organizationIds: [a, b], now: NOW });
    await pg.query(`update portal.organizations set do_not_contact = true where id = $1`, [a]);
    const deal = (await pg.query<any>(`select id from portal.crm_deals where organization_id = $1`, [b])).rows[0].id;
    await db.rpc('crm_move_stage', { adminId: OWNER, dealId: deal, stage: 'lost', lostReason: 'No budget', now: NOW });
    const rows = await q('pipeline');
    expect(rows).toHaveLength(2);
    expect(rows[1]).toEqual(expect.arrayContaining(['ZZ Test Open', 'New', 'Referral', 'RFP', 'yes']));
    const closed = await q('closed_deals');
    expect(closed).toHaveLength(2);
    expect(closed[1]).toEqual(expect.arrayContaining(['ZZ Test Closed', 'Lost', 'No budget']));
  });

  it('contacts, source performance and revenue by month count what happened', async () => {
    const a = await org('ZZ Test A');
    await pg.query(`insert into portal.crm_contacts (organization_id, name, email, is_main) values ($1, 'ZZ Test Person', 'zz@example.test', true)`, [a]);
    await db.rpc('crm_add_to_pipeline', { adminId: OWNER, organizationIds: [a], stage: 'contacted', now: NOW });
    const deal = (await pg.query<any>(`select id from portal.crm_deals`)).rows[0].id;
    await pg.query(`update portal.crm_deals set value_estimate = 4500 where id = $1`, [deal]);
    await db.rpc('crm_move_stage', { adminId: OWNER, dealId: deal, stage: 'won', now: NOW });
    const contacts = await q('contacts');
    expect(contacts[1]).toEqual(expect.arrayContaining(['ZZ Test Person', 'ZZ Test A', 'zz@example.test', 'Lead', 'Won']));
    const src = await q('source_performance');
    expect(src[0]).toEqual(['Source', 'Organizations', 'Deals', 'Reached Contacted', 'Reached Call booked', 'Reached Qualified', 'Reached Proposal sent', 'Won', 'Lost']);
    expect(src[1]).toEqual(['Referral', '1', '1', '1', '1', '1', '1', '1', '0']);
    const rev = await q('revenue_by_month', '?from=2026-01-01&to=2026-12-31');
    expect(rev).toHaveLength(13);
    const month = new Date().toISOString().slice(0, 7);
    const row = rev.find((r) => r[0] === month);
    expect(row).toBeTruthy();
  });

  it('invoices, overdue and projects read the client work', async () => {
    const c = await org('ZZ Test Client', 'client');
    const pr = (await pg.query<any>(`insert into portal.projects (organization_id, name) values ($1, 'ZZ Test course') returning id`, [c])).rows[0].id;
    await pg.query(`insert into portal.invoices (organization_id, project_id, label, amount_cents, status, sent_on, follow_up_on, created_by_admin) values ($1, $2, 'Deposit', 150000, 'sent', '2026-11-01', '2026-11-05', $3)`, [c, pr, OWNER]);
    await pg.query(`insert into portal.steps (project_id, type, for_whom, title, status, due_at, sort_order) values ($1, 'info', 'client_team', 'Send logo', 'open', '2026-11-01T12:00:00Z', 1)`, [pr]);
    const inv = await q('invoices');
    expect(inv[1]).toEqual(['ZZ Test Client', 'ZZ Test course', 'Deposit', '1500', 'USD', 'sent', '2026-11-01', '', expect.any(String)]);
    const late = await q('overdue_late');
    expect(late.map((r) => r[0]).slice(1).sort()).toEqual(['Invoice', 'Step']);
    const proj = await q('projects');
    expect(proj[1]).toEqual(expect.arrayContaining(['ZZ Test Client', 'ZZ Test course']));
    const clients = await q('clients');
    expect(clients[1]![0]).toBe('ZZ Test Client');
    expect(clients[1]).toEqual(expect.arrayContaining(['Client']));
  });

  it('quiet leads honours the number of days', async () => {
    const a = await org('ZZ Test Quiet');
    await db.rpc('crm_add_to_pipeline', { adminId: OWNER, organizationIds: [a], now: NOW });
    await pg.query(`alter table portal.crm_deal_stage_history disable trigger crm_stage_history_append_only`);
    await pg.query(`alter table portal.crm_timeline disable trigger crm_timeline_append_only`);
    for (const t of ['crm_deals', 'crm_deal_stage_history', 'crm_timeline']) await pg.query(`update portal.${t} set created_at = '2020-01-01T00:00:00Z'`);
    expect((await q('quiet_leads', '?days=21')).length).toBe(2);
    expect((await q('quiet_leads', '?days=3650')).length).toBe(1);
    expect((await get('quiet_leads', '?days=100000')).status).toBe(400);
  });
});

describe('safety', () => {
  it('a formula in a name is guarded, and private notes never reach any report', async () => {
    const a = await org('=HYPERLINK("http://x.example")');
    await db.rpc('crm_add_to_pipeline', { adminId: OWNER, organizationIds: [a], now: NOW });
    await pg.query(`insert into portal.private_notes (organization_id, body) values ($1, 'SECRET-PRIVATE-NOTE')`, [a]);
    await db.rpc('crm_add_note', { adminId: OWNER, organizationId: a, body: 'SECRET-TIMELINE-NOTE', now: NOW });
    let all = '';
    for (const n of ['clients', 'pipeline', 'closed_deals', 'projects', 'invoices', 'contacts', 'revenue_by_month', 'source_performance', 'quiet_leads', 'overdue_late']) {
      all += await (await get(n, '?days=1')).text();
    }
    expect(all).toContain(`"'=HYPERLINK(""http://x.example"")"`);
    expect(all).not.toContain('SECRET');
  });
  it('refuses a report of more than 10,000 rows with too_many_rows', async () => {
    await pg.query(`insert into portal.organizations (name, lifecycle, people_limit) select 'ZZ Test ' || g, 'lead', 3 from generate_series(1, 10001) g`);
    await pg.query(`insert into portal.crm_contacts (organization_id, name, is_main) select id, 'p', true from portal.organizations`);
    const res = await get('contacts');
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: 'too_many_rows' });
  });
});
