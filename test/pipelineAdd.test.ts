import { PGlite } from '@electric-sql/pglite';
import { beforeEach, describe, expect, it } from 'vitest';
import { DbError } from '../src/lib/db';
import { freshDatabase, PgDb } from './pgDb';
import { setup } from './helpers';

// Add contacts to the pipeline, the column limits and quiet leads (migration 0062).
const OWNER = '00000000-0000-4000-8000-000000000001';
const ASSISTANT = '00000000-0000-4000-8000-000000000002';
let pg: PGlite;
let db: PgDb;

const refused = async (p: Promise<unknown>, reason: string) => {
  const e = await p.then(() => null, (x) => x);
  expect(e).toBeInstanceOf(DbError);
  expect((e as DbError).reason).toBe(reason);
};
async function contact(name: string, extra: { lifecycle?: string; archived?: boolean } = {}) {
  const id = (await pg.query<{ id: string }>(
    `insert into portal.organizations (name, lifecycle, people_limit, archived_at) values ($1, $2, 3, $3) returning id`,
    [name, extra.lifecycle ?? 'lead', extra.archived ? new Date().toISOString() : null])).rows[0]!.id;
  await pg.query(`insert into portal.crm_contacts (organization_id, name, is_main) values ($1, $2, true)`, [id, `${name} person`]);
  return id;
}
const add = (ids: string[], extra: Record<string, unknown> = {}) =>
  db.rpc<any>('crm_add_to_pipeline', { adminId: OWNER, organizationIds: ids, now: '2026-12-08T15:00:00Z', ...extra });
const count = async (sql: string, params: unknown[] = []) => Number((await pg.query<{ n: number }>(sql, params)).rows[0]!.n);

beforeEach(async () => {
  pg = await freshDatabase();
  db = new PgDb(pg);
  await pg.query(`insert into portal.admins (id, email, role) values ($1, 'owner@trts.example', 'owner'), ($2, 'assistant@trts.example', 'assistant')`, [OWNER, ASSISTANT]);
});

describe('add to the pipeline', () => {
  it('gives each contact without a deal one, in the chosen stage (default New), with history, timeline and log', async () => {
    const a = await contact('ZZ Test A');
    const b = await contact('ZZ Test B');
    const r = await add([a, b]);
    expect(r).toMatchObject({ added: 2, stage: 'to_contact', skipped: [], needsConfirm: null });
    const deals = (await pg.query<any>(`select organization_id, stage, title from portal.crm_deals order by title`)).rows;
    expect(deals).toEqual([{ organization_id: a, stage: 'to_contact', title: 'ZZ Test A' }, { organization_id: b, stage: 'to_contact', title: 'ZZ Test B' }]);
    expect(await count(`select count(*) n from portal.crm_deal_stage_history where to_stage = 'to_contact' and from_stage is null`)).toBe(2);
    expect((await pg.query<any>(`select title from portal.crm_timeline where organization_id = $1`, [a])).rows[0].title).toBe('Added to the pipeline: New');
    expect(await count(`select count(*) n from portal.activity_log where event = 'deal_added_to_pipeline'`)).toBe(2);
    const board = await db.rpc<any[]>('crm_board', {});
    expect(board.map((x) => x.organizationName).sort()).toEqual(['ZZ Test A', 'ZZ Test B']);
  });

  it('can start in another stage, and refuses Won, Lost and unknown stages', async () => {
    const a = await contact('ZZ Test A');
    expect((await add([a], { stage: 'nurture' })).stage).toBe('nurture');
    const b = await contact('ZZ Test B');
    await refused(add([b], { stage: 'won' }), 'invalid_input');
    await refused(add([b], { stage: 'lost' }), 'invalid_input');
    await refused(add([b], { stage: 'whatever' }), 'invalid_input');
    await refused(add([]), 'invalid_input');
  });

  it('skips what already has an open deal, clients, archived and unknown ones, and says why', async () => {
    const a = await contact('ZZ Test A');
    const client = await contact('ZZ Test Client', { lifecycle: 'client' });
    const gone = await contact('ZZ Test Gone', { archived: true });
    await add([a]);
    const r = await add([a, client, gone, '99999999-9999-4999-8999-999999999999']);
    expect(r.added).toBe(0);
    expect(r.skipped).toEqual(expect.arrayContaining([
      { organizationId: a, reason: 'has_deal' }, { organizationId: client, reason: 'not_a_lead' },
      { organizationId: gone, reason: 'not_found' }, { organizationId: '99999999-9999-4999-8999-999999999999', reason: 'not_found' },
    ]));
  });

  it('a contact whose only deal is Lost can be added again', async () => {
    const a = await contact('ZZ Test A');
    await add([a]);
    const deal = (await pg.query<any>(`select id from portal.crm_deals`)).rows[0].id;
    await db.rpc('crm_move_stage', { adminId: OWNER, dealId: deal, stage: 'lost', lostReason: 'no budget', now: '2026-12-08T15:00:00Z' });
    expect((await add([a])).added).toBe(1);
    expect(await count(`select count(*) n from portal.crm_deals`)).toBe(2);
  });

  it('stops at 25 in New and writes nothing until the owner confirms, then goes ahead with force', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 27; i++) ids.push(await contact(`ZZ Test ${String(i).padStart(2, '0')}`));
    await add(ids.slice(0, 20));
    const r = await add(ids.slice(20));
    expect(r).toMatchObject({ added: 0, needsConfirm: { current: 20, adding: 7, limit: 25 } });
    expect(await count(`select count(*) n from portal.crm_deals`)).toBe(20);
    const forced = await add(ids.slice(20), { force: true });
    expect(forced).toMatchObject({ added: 7, needsConfirm: null });
    expect(await count(`select count(*) n from portal.crm_deals where stage = 'to_contact'`)).toBe(27);
  });

  it('counts Contacted on its own, and puts no limit on the other stages', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 30; i++) ids.push(await contact(`ZZ Test ${String(i).padStart(2, '0')}`));
    expect((await add(ids.slice(0, 25))).added).toBe(25);
    expect((await add(ids.slice(25, 28), { stage: 'contacted' })).added).toBe(3);
    expect((await add(ids.slice(28), { stage: 'nurture' })).added).toBe(2);
    expect(await db.rpc('crm_pipeline_settings', {})).toEqual({ newLimit: 25, contactedLimit: 25, cardsPerColumn: 8, quietDays: 21 });
  });

  it('is owner only', async () => {
    const a = await contact('ZZ Test A');
    await refused(db.rpc('crm_add_to_pipeline', { adminId: ASSISTANT, organizationIds: [a] }), 'not_owner');
    await refused(db.rpc('crm_move_stages', { adminId: ASSISTANT, dealIds: [a], stage: 'nurture' }), 'not_owner');
  });
});

describe('add contact without a deal', () => {
  it('addToPipeline false makes the contact and no deal; the default still makes a deal', async () => {
    const r = await db.rpc<any>('crm_create_lead', { adminId: OWNER, organizationName: 'ZZ Test Plain', contactName: 'Pat', addToPipeline: false });
    expect(r).toMatchObject({ created: true });
    expect(r.dealId ?? null).toBeNull();
    expect(await count(`select count(*) n from portal.crm_deals`)).toBe(0);
    expect(await count(`select count(*) n from portal.crm_contacts`)).toBe(1);
    expect((await pg.query<any>(`select title from portal.crm_timeline`)).rows[0].title).toBe('Contact added');
    const both = await db.rpc<any>('crm_create_lead', { adminId: OWNER, organizationName: 'ZZ Test On Board', contactName: 'Sam' });
    expect(both.dealId).toBeTruthy();
    expect(await count(`select count(*) n from portal.crm_deals`)).toBe(1);
    const rows = await db.rpc<any[]>('crm_list_contacts', {});
    expect(rows.find((x) => x.name === 'ZZ Test Plain')).toMatchObject({ stage: null, lifecycle: 'lead' });
  });
});

describe('quiet leads and the batch move', () => {
  async function dealAt(name: string, stage: string, daysAgo: number) {
    const o = await contact(name);
    await add([o], { stage: stage === 'proposal_sent' ? 'contacted' : stage, force: true });
    const d = (await pg.query<any>(`select id from portal.crm_deals where organization_id = $1`, [o])).rows[0].id;
    if (stage === 'proposal_sent') await db.rpc('crm_move_stage', { adminId: OWNER, dealId: d, stage, now: '2026-12-08T15:00:00Z' });
    const at = new Date(Date.parse('2026-12-08T15:00:00Z') - daysAgo * 86400000).toISOString();
    await pg.query(`update portal.crm_deals set created_at = $2 where id = $1`, [d, at]);
    // History tables refuse edits; the test backdates them with the guards off, then puts the guards back.
    await pg.query(`alter table portal.crm_deal_stage_history disable trigger crm_stage_history_append_only`);
    await pg.query(`alter table portal.crm_timeline disable trigger crm_timeline_append_only`);
    await pg.query(`update portal.crm_deal_stage_history set created_at = $2 where deal_id = $1`, [d, at]);
    await pg.query(`update portal.crm_timeline set created_at = $2 where organization_id = $1`, [o, at]);
    await pg.query(`alter table portal.crm_deal_stage_history enable trigger crm_stage_history_append_only`);
    await pg.query(`alter table portal.crm_timeline enable trigger crm_timeline_append_only`);
    return { o, d };
  }
  const quiet = (extra: Record<string, unknown> = {}) => db.rpc<any[]>('crm_quiet_leads', { now: '2026-12-08T15:00:00Z', ...extra });

  it('lists open leads quiet for 21 days or more, oldest first, and nothing newer', async () => {
    await dealAt('ZZ Test Fresh', 'to_contact', 5);
    const old = await dealAt('ZZ Test Old', 'contacted', 40);
    const edge = await dealAt('ZZ Test Edge', 'meeting_scheduled', 21);
    await dealAt('ZZ Test Later', 'nurture', 90);
    await dealAt('ZZ Test Proposal', 'proposal_sent', 90);
    const list = await quiet();
    expect(list.map((x) => x.organizationName)).toEqual(['ZZ Test Old', 'ZZ Test Edge']);
    expect(list[0]).toMatchObject({ dealId: old.d, daysQuiet: 40, stage: 'contacted', contactName: 'ZZ Test Old person' });
    expect(list[1]).toMatchObject({ dealId: edge.d, daysQuiet: 21 });
    expect((await quiet({ days: 3 })).length).toBe(3);
  });

  it('a note on the timeline makes the lead not quiet any more', async () => {
    const x = await dealAt('ZZ Test Old', 'contacted', 40);
    expect((await quiet()).length).toBe(1);
    await db.rpc('crm_add_note', { adminId: OWNER, organizationId: x.o, body: 'Called, left a message' });
    expect(await quiet()).toEqual([]);
  });

  it('moves many deals to Nurture with the usual history, and refuses Lost, Won and too many', async () => {
    const a = await dealAt('ZZ Test A', 'contacted', 40);
    const b = await dealAt('ZZ Test B', 'to_contact', 30);
    const r = await db.rpc<any>('crm_move_stages', { adminId: OWNER, dealIds: [a.d, b.d], stage: 'nurture', now: '2026-12-08T15:00:00Z' });
    expect(r).toEqual({ moved: 2, stage: 'nurture' });
    expect(await count(`select count(*) n from portal.crm_deals where stage = 'nurture'`)).toBe(2);
    expect(await count(`select count(*) n from portal.crm_deal_stage_history where to_stage = 'nurture'`)).toBe(2);
    expect(await quiet()).toEqual([]);
    await refused(db.rpc('crm_move_stages', { adminId: OWNER, dealIds: [a.d], stage: 'lost' }), 'invalid_input');
    await refused(db.rpc('crm_move_stages', { adminId: OWNER, dealIds: [a.d], stage: 'won' }), 'invalid_input');
    await refused(db.rpc('crm_move_stages', { adminId: OWNER, dealIds: [], stage: 'nurture' }), 'invalid_input');
  });
});

describe('pipeline intake API', () => {
  const owner = 'owner@trts.example';
  const assistant = 'assistant@trts.example';
  const admin = { Cookie: `trts_session=tok:user-${owner}:aal2` };
  const asst = { Cookie: `trts_session=tok:user-${assistant}:aal2` };
  it('the owner adds and moves; the assistant can read settings and quiet leads but not write', async () => {
    const ctx = setup({ db });
    ctx.directory.admins.push({ id: OWNER, authUserId: `user-${owner}`, email: owner, role: 'owner' }, { id: ASSISTANT, authUserId: `user-${assistant}`, email: assistant, role: 'assistant' });
    ctx.auth.verifiedFactors.set(`user-${owner}`, 'f1');
    ctx.auth.verifiedFactors.set(`user-${assistant}`, 'f2');
    const o = await contact('ZZ Test A');
    const post = (path: string, data: unknown, headers: Record<string, string>) =>
      ctx.call(path, { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
    const added = await post('/api/admin/crm/pipeline/add', { organizationIds: [o] }, admin);
    expect(added.status).toBe(200);
    expect(await added.json()).toMatchObject({ added: 1, stage: 'to_contact' });
    expect((await post('/api/admin/crm/pipeline/add', { organizationIds: [o] }, asst)).status).toBe(403);
    expect((await post('/api/admin/crm/pipeline/add', { organizationIds: [] }, admin)).status).toBe(400);
    expect((await ctx.call('/api/admin/crm/pipeline-settings', { headers: asst })).status).toBe(200);
    expect(await (await ctx.call('/api/admin/crm/quiet-leads', { headers: asst })).json()).toEqual({ leads: [] });
    const deal = (await pg.query<any>(`select id from portal.crm_deals`)).rows[0].id;
    expect((await post('/api/admin/crm/pipeline/move', { dealIds: [deal], stage: 'nurture' }, admin)).status).toBe(200);
    expect((await post('/api/admin/crm/pipeline/move', { dealIds: [deal], stage: 'nurture' }, asst)).status).toBe(403);
  });
});
