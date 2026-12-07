import { PGlite } from '@electric-sql/pglite';
import { beforeEach, describe, expect, it } from 'vitest';
import { DbError } from '../src/lib/db';
import { freshDatabase, PgDb } from './pgDb';

// The RFP label with its own stages, and the setting for how long Lost cards stay (migration 0069).
const OWNER = '00000000-0000-4000-8000-000000000001';
const ASSISTANT = '00000000-0000-4000-8000-000000000002';
let pg: PGlite;
let db: PgDb;

const refused = async (p: Promise<unknown>, reason: string) => {
  const e = await p.then(() => null, (x) => x);
  expect(e).toBeInstanceOf(DbError);
  expect((e as DbError).reason).toBe(reason);
};
async function contact(name: string, stage = 'to_contact', tags: string[] = []) {
  const org = (await pg.query<{ id: string }>(`insert into portal.organizations (name, lifecycle, tags) values ($1, 'lead', $2) returning id`, [name, tags])).rows[0]!.id;
  const deal = (await pg.query<{ id: string }>(`insert into portal.crm_deals (organization_id, title, stage) values ($1, $2, $3) returning id`, [org, name, stage])).rows[0]!.id;
  return { org, deal };
}
const move = (dealId: string, stage: string, extra: Record<string, unknown> = {}) =>
  db.rpc<any>('crm_move_stage', { adminId: OWNER, dealId, stage, now: '2026-12-08T15:00:00Z', ...extra });
const setRfp = (organizationId: string, value: boolean, adminId = OWNER) => db.rpc<any>('crm_set_rfp', { adminId, organizationId, value, now: '2026-12-08T15:00:00Z' });
const stageOf = async (deal: string) => (await pg.query<any>(`select stage from portal.crm_deals where id = $1`, [deal])).rows[0].stage;

beforeEach(async () => {
  pg = await freshDatabase();
  db = new PgDb(pg);
  await pg.query(`insert into portal.admins (id, email, role) values ($1, 'owner@trts.example', 'owner'), ($2, 'assistant@trts.example', 'assistant')`, [OWNER, ASSISTANT]);
});

describe('RFP label', () => {
  it('turning it on adds the RFP tag and moves the open deal to RFP applied, with history and timeline', async () => {
    const a = await contact('ZZ RFP A', 'contacted', ['Camp']);
    expect(await setRfp(a.org, true)).toEqual({ isRfp: true });
    expect(await stageOf(a.deal)).toBe('rfp_applied');
    expect((await pg.query<any>(`select tags from portal.organizations where id = $1`, [a.org])).rows[0].tags).toEqual(['Camp', 'RFP']);
    expect((await pg.query<any>(`select title from portal.crm_timeline where organization_id = $1`, [a.org])).rows[0].title).toBe('Stage: Contacted to RFP applied');
    expect((await pg.query<any>(`select to_stage from portal.crm_deal_stage_history where deal_id = $1`, [a.deal])).rows[0].to_stage).toBe('rfp_applied');
    const board = await db.rpc<any[]>('crm_board', {});
    expect(board[0]).toMatchObject({ stage: 'rfp_applied', isRfp: true });
  });

  it('is case-insensitive for a tag that was already there, and does nothing twice', async () => {
    const a = await contact('ZZ RFP B', 'to_contact', ['rfp']);
    expect(await setRfp(a.org, true)).toEqual({ isRfp: true });
    expect(await stageOf(a.deal)).toBe('to_contact');
    const board = await db.rpc<any[]>('crm_board', {});
    expect(board[0]!.isRfp).toBe(true);
  });

  it('turning it off removes the tag and sends RFP deals back to New; Won and Lost stay', async () => {
    const a = await contact('ZZ RFP C');
    await setRfp(a.org, true);
    expect(await setRfp(a.org, false)).toEqual({ isRfp: false });
    expect(await stageOf(a.deal)).toBe('to_contact');
    expect((await pg.query<any>(`select tags from portal.organizations where id = $1`, [a.org])).rows[0].tags).toEqual([]);
    const w = await contact('ZZ RFP D', 'won', ['RFP']);
    await setRfp(w.org, false);
    expect(await stageOf(w.deal)).toBe('won');
  });

  it('is for the owner only', async () => {
    const a = await contact('ZZ RFP E');
    await refused(setRfp(a.org, true, ASSISTANT), 'not_owner');
  });
});

describe('RFP stages', () => {
  it('lets an RFP contact move between applied, expired, won and lost', async () => {
    const a = await contact('ZZ RFP F');
    await setRfp(a.org, true);
    await move(a.deal, 'rfp_expired');
    expect(await stageOf(a.deal)).toBe('rfp_expired');
    expect((await pg.query<any>(`select lost_at from portal.crm_deals where id = $1`, [a.deal])).rows[0].lost_at).not.toBeNull();
    await move(a.deal, 'rfp_applied');
    expect((await pg.query<any>(`select lost_at from portal.crm_deals where id = $1`, [a.deal])).rows[0].lost_at).toBeNull();
    await move(a.deal, 'won');
    expect(await stageOf(a.deal)).toBe('won');
    await move(a.deal, 'rfp_applied');
    await refused(move(a.deal, 'lost'), 'invalid_input');
    await move(a.deal, 'lost', { lostReason: 'Chose someone else' });
    expect(await stageOf(a.deal)).toBe('lost');
  });

  it('keeps the normal stages away from an RFP contact, and the RFP stages away from others', async () => {
    const a = await contact('ZZ RFP G');
    await setRfp(a.org, true);
    await refused(move(a.deal, 'contacted'), 'invalid_input');
    await refused(move(a.deal, 'nurture'), 'invalid_input');
    const b = await contact('ZZ Plain');
    await refused(move(b.deal, 'rfp_applied'), 'invalid_input');
    await refused(move(b.deal, 'rfp_expired'), 'invalid_input');
  });

  it('counts RFP expired as closed and RFP applied as an opportunity in the funnel words', async () => {
    expect((await pg.query<any>(`select portal.crm_stage_category('rfp_applied') a, portal.crm_stage_category('rfp_expired') e`)).rows[0]).toEqual({ a: 'opportunity', e: 'closed' });
    expect((await pg.query<any>(`select portal.crm_stage_label('rfp_applied') a, portal.crm_stage_label('rfp_expired') e`)).rows[0]).toEqual({ a: 'RFP applied', e: 'RFP expired' });
  });
});

describe('how long Lost cards stay on the board', () => {
  const lostAt = (deal: string, iso: string) => pg.query(`update portal.crm_deals set lost_at = $2 where id = $1`, [deal, iso]);

  it('is 5 days by default, and applies to Lost and RFP expired alike', async () => {
    const l = await contact('ZZ Lost fresh', 'lost');
    const o = await contact('ZZ Lost old', 'lost');
    const e = await contact('ZZ Expired old', 'rfp_expired', ['RFP']);
    await lostAt(l.deal, '2026-12-05T12:00:00Z'); // 3 days ago
    await lostAt(o.deal, '2026-12-01T12:00:00Z'); // 7 days ago
    await lostAt(e.deal, '2026-12-01T12:00:00Z');
    const names = (await db.rpc<any[]>('crm_board', { now: '2026-12-08T15:00:00Z' })).map((x) => x.organizationName);
    expect(names).toEqual(['ZZ Lost fresh']);
  });

  it('follows the setting; the owner changes it, the assistant cannot, and the value is checked', async () => {
    const o = await contact('ZZ Lost old', 'lost');
    await pg.query(`update portal.crm_deals set lost_at = '2026-12-01T12:00:00Z' where id = $1`, [o.deal]);
    const board = () => db.rpc<any[]>('crm_board', { now: '2026-12-08T15:00:00Z' });
    expect(await board()).toHaveLength(0);
    const screen = await db.rpc<any>('admin_set_lost_keep_days', { adminId: OWNER, days: 10, now: '2026-12-08T15:00:00Z' });
    expect(screen.lostKeepDays).toBe(10);
    expect(await board()).toHaveLength(1);
    expect((await db.rpc<any>('admin_automations', { adminId: ASSISTANT })).lostKeepDays).toBe(10);
    await refused(db.rpc('admin_set_lost_keep_days', { adminId: ASSISTANT, days: 3 }), 'not_owner');
    await refused(db.rpc('admin_set_lost_keep_days', { adminId: OWNER, days: 0 }), 'invalid_input');
    await refused(db.rpc('admin_set_lost_keep_days', { adminId: OWNER, days: 400 }), 'invalid_input');
    await refused(db.rpc('admin_set_lost_keep_days', { adminId: OWNER, days: 'abc' }), 'invalid_input');
    expect(await pg.query(`select 1 from portal.activity_log where event = 'lost_keep_days_changed'`).then((r) => r.rows.length)).toBe(1);
  });
});
