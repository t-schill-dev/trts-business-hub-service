import { PGlite } from '@electric-sql/pglite';
import { beforeEach, describe, expect, it } from 'vitest';
import { DbError } from '../src/lib/db';
import { freshDatabase, PgDb } from './pgDb';

// Contacts import (migration 0061), on the real migrations in an in-memory Postgres.
const OWNER = '00000000-0000-4000-8000-000000000001';
const ASSISTANT = '00000000-0000-4000-8000-000000000002';
let pg: PGlite;
let db: PgDb;

const refused = async (p: Promise<unknown>, reason: string) => {
  const e = await p.then(() => null, (x) => x);
  expect(e).toBeInstanceOf(DbError);
  expect((e as DbError).reason).toBe(reason);
};
const run = (rows: Record<string, unknown>[], extra: Record<string, unknown> = {}) =>
  db.rpc<any>('crm_import_contacts', { adminId: OWNER, fileName: 'macro.csv', dryRun: false, rows: rows.map((r, i) => ({ line: i + 2, ...r })), ...extra });
const count = async (sql: string, params: unknown[] = []) => Number((await pg.query<{ n: number }>(sql, params)).rows[0]!.n);

beforeEach(async () => {
  pg = await freshDatabase();
  db = new PgDb(pg);
  await pg.query(`insert into portal.admins (id, email, role) values ($1, 'owner@trts.example', 'owner'), ($2, 'assistant@trts.example', 'assistant')`, [OWNER, ASSISTANT]);
});

describe('contacts import', () => {
  it('a dry run writes nothing and says what would happen, row by row', async () => {
    const r = await run([
      { organization: 'Harbor Schools', contactName: 'Dana Lee', email: 'dana@harbor.example' },
      { organization: 'Pine Clinic', contactName: '', email: 'not-an-email' },
      { organization: '', contactName: '' },
    ], { dryRun: true });
    expect(r.batchId).toBeNull();
    expect(r.summary).toMatchObject({ rows: 3, add: 1, problem: 2, duplicate: 0, organizations: 1 });
    expect(r.rows.map((x: any) => [x.line, x.status])).toEqual([[2, 'add'], [3, 'problem'], [4, 'problem']]);
    expect(r.rows[1].problems).toEqual(['bad_email']);
    expect(r.rows[2].problems).toEqual(['no_name']);
    expect(await count(`select count(*) n from portal.organizations`)).toBe(0);
    expect(await count(`select count(*) n from portal.import_batches`)).toBe(0);
  });

  it('adds contacts without a deal when there is no stage, and without email when there is none', async () => {
    const r = await run([{ organization: 'Form Only Org', contactName: 'Sam Ortiz', note: 'Reached through their contact form' }]);
    expect(r.summary).toMatchObject({ add: 1, organizations: 1, contacts: 1, deals: 0 });
    const org = (await pg.query<any>(`select * from portal.organizations`)).rows[0];
    expect(org).toMatchObject({ name: 'Form Only Org', lifecycle: 'lead', import_batch_id: r.batchId, source: 'Import: macro.csv' });
    expect(await count(`select count(*) n from portal.crm_deals`)).toBe(0);
    expect((await pg.query<any>(`select email, is_main from portal.crm_contacts`)).rows).toEqual([{ email: null, is_main: true }]);
    const t = (await pg.query<any>(`select kind, title, body from portal.crm_timeline`)).rows;
    expect(t).toEqual([{ kind: 'imported', title: 'Imported from macro.csv', body: 'Reached through their contact form' }]);
    // Not on the Pipeline board.
    expect(await db.rpc<any[]>('crm_board', {})).toEqual([]);
  });

  it('makes a deal in the given stage, groups people of one organization, and fires no automation', async () => {
    const r = await run([
      { organization: 'Harbor Schools', contactName: 'Dana Lee', email: 'Dana@Harbor.example', stage: 'contacted', need: 'Staff training', nextStep: 'Call back', followUpOn: '2026-12-15', valueEstimate: '4500', tags: ['Fit: Strong'], lastContacted: '2026-11-20' },
      { organization: 'harbor schools', contactName: 'Ray Diaz', email: 'ray@harbor.example', stage: 'nurture', tags: ['Channel: Email'] },
      { organization: 'Old Friend LLC', contactName: 'Pat Kim', stage: 'past_client', nextStep: 'ignored' },
    ]);
    expect(r.summary).toMatchObject({ add: 3, organizations: 2, contacts: 3, deals: 1 });
    expect(r.rows.find((x: any) => x.line === 3).warnings).toEqual(['stage_from_first_row']);
    expect(r.rows.find((x: any) => x.line === 4).warnings).toEqual(['no_stage_no_deal']);
    const deal = (await pg.query<any>(`select stage, need, next_step, follow_up_on::text f, value_estimate::text v from portal.crm_deals`)).rows;
    expect(deal).toEqual([{ stage: 'contacted', need: 'Staff training', next_step: 'Call back', f: '2026-12-15', v: '4500.00' }]);
    const harbor = (await pg.query<any>(`select id, tags from portal.organizations where name = 'Harbor Schools'`)).rows[0];
    expect(harbor.tags).toEqual(['Channel: Email', 'Fit: Strong']);
    expect((await pg.query<any>(`select email from portal.crm_contacts where organization_id = $1 order by is_main desc`, [harbor.id])).rows.map((x) => x.email))
      .toEqual(['dana@harbor.example', 'ray@harbor.example']);
    expect((await pg.query<any>(`select lifecycle from portal.organizations where name = 'Old Friend LLC'`)).rows[0].lifecycle).toBe('past_client');
    expect((await pg.query<any>(`select body from portal.crm_timeline where organization_id = $1`, [harbor.id])).rows[0].body).toBe('Last contacted: 2026-11-20');
    expect(await count(`select count(*) n from portal.automation_events`)).toBe(0);
    expect(await count(`select count(*) n from portal.crm_deal_stage_history`)).toBe(1);
    expect(await count(`select count(*) n from portal.activity_log where event = 'contacts_imported'`)).toBe(1);
  });

  it('still fires automations for a normal stage change after an import', async () => {
    await run([{ organization: 'Harbor', contactName: 'Dana', stage: 'to_contact' }]);
    const deal = (await pg.query<any>(`select id from portal.crm_deals`)).rows[0].id;
    await db.rpc('crm_move_stage', { adminId: OWNER, dealId: deal, stage: 'contacted', now: '2026-12-06T15:00:00Z' });
    expect(await count(`select count(*) n from portal.automation_events`)).toBe(1);
  });

  it('skips what is already in the database, and flags a shared work domain as a possible duplicate', async () => {
    await db.rpc('crm_create_lead', { adminId: OWNER, organizationName: 'Harbor Schools', contactName: 'Dana', email: 'dana@harbor.example' });
    const r = await run([
      { organization: 'Harbor District', contactName: 'Dana', email: 'dana@harbor.example' },
      { organization: 'harbor schools', contactName: 'New Person' },
      { organization: 'Harbor Annex', contactName: 'Lou', email: 'lou@harbor.example' },
    ]);
    expect(r.rows.map((x: any) => x.status)).toEqual(['duplicate', 'duplicate', 'add']);
    expect(r.rows[0].match).toMatchObject({ name: 'Harbor Schools', reasons: expect.arrayContaining(['same_email']) });
    expect(r.rows[2].warnings).toEqual(['possible_duplicate']);
    const annex = (await pg.query<any>(`select possible_duplicate_of from portal.organizations where name = 'Harbor Annex'`)).rows[0];
    expect(annex.possible_duplicate_of).toBe(r.rows[0].match.organizationId);
    expect(r.summary).toMatchObject({ add: 1, duplicate: 2, organizations: 1 });
    expect((await pg.query<any>(`select rows_skipped from portal.import_batches`)).rows[0].rows_skipped).toBe(2);
  });

  it('checks every field and reports plain problem codes', async () => {
    const r = await run([
      { organization: 'A', followUpOn: '12/15/2026' },
      { organization: 'B', followUpOn: '2026-02-30' },
      { organization: 'C', stage: 'Call booked' },
      { organization: 'D', valueEstimate: '4,500' },
      { organization: 'E', origin: 'web' },
      { organization: 'x'.repeat(201) },
      { organization: 'F', tags: Array.from({ length: 11 }, (_, i) => `t${i}`) },
    ], { dryRun: true });
    expect(r.rows.map((x: any) => x.problems)).toEqual([['bad_date'], ['bad_date'], ['bad_stage'], ['bad_number'], ['bad_origin'], ['too_long'], ['too_many_tags']]);
  });

  it('is owner only, and refuses an empty or oversized file', async () => {
    await refused(db.rpc('crm_import_contacts', { adminId: ASSISTANT, dryRun: true, rows: [{ organization: 'A' }] }), 'not_owner');
    await refused(run([]), 'invalid_input');
    await refused(run(Array.from({ length: 2001 }, (_, i) => ({ organization: `Org ${i}` })), { dryRun: true }), 'too_many_rows');
  });

  it('undo removes untouched organizations and keeps the ones someone worked on', async () => {
    const r = await run([
      { organization: 'Untouched', contactName: 'A', stage: 'to_contact' },
      { organization: 'Worked On', contactName: 'B', stage: 'to_contact' },
      { organization: 'Just Contacts', contactName: 'C' },
    ]);
    const worked = (await pg.query<any>(`select id from portal.organizations where name = 'Worked On'`)).rows[0].id;
    await db.rpc('crm_add_note', { adminId: OWNER, organizationId: worked, body: 'Called, interested' });
    const u = await db.rpc<any>('crm_undo_import', { adminId: OWNER, batchId: r.batchId, now: new Date().toISOString() });
    expect(u).toEqual({ removed: 2, kept: [{ organizationId: worked, name: 'Worked On' }] });
    expect((await pg.query<any>(`select name from portal.organizations`)).rows.map((x) => x.name)).toEqual(['Worked On']);
    const list = await db.rpc<any[]>('crm_list_imports', { now: new Date().toISOString() });
    expect(list[0]).toMatchObject({ fileName: 'macro.csv', organizationsRemoved: 2, canUndo: false });
    await refused(db.rpc('crm_undo_import', { adminId: OWNER, batchId: r.batchId }), 'already_undone');
  });

  it('undo is refused after 7 days and for the assistant', async () => {
    const r = await run([{ organization: 'Late', contactName: 'A' }]);
    await refused(db.rpc('crm_undo_import', { adminId: ASSISTANT, batchId: r.batchId }), 'not_owner');
    const later = new Date(Date.now() + 8 * 86400000).toISOString();
    expect((await db.rpc<any[]>('crm_list_imports', { now: later }))[0].canUndo).toBe(false);
    await refused(db.rpc('crm_undo_import', { adminId: OWNER, batchId: r.batchId, now: later }), 'undo_expired');
  });
});
