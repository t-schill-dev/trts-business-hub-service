import { PGlite } from '@electric-sql/pglite';
import { beforeEach, describe, expect, it } from 'vitest';
import { DbError } from '../src/lib/db';
import { freshDatabase, PgDb } from './pgDb';

// Decisions and round comments (migration 0050), on the real migrations in an in-memory Postgres.

const ADMIN = '00000000-0000-4000-8000-000000000001';
const MON = '2026-12-07T15:00:00Z';
const TUE = '2026-12-08T15:00:00Z';

let pg: PGlite;
let db: PgDb;

async function org(name: string, approverEmail: string, otherEmail: string) {
  const o = (await pg.query<{ id: string }>(`insert into portal.organizations (name, people_limit) values ($1, 3) returning id`, [name])).rows[0]!.id;
  const approver = (await pg.query<{ id: string }>(`insert into portal.people (organization_id, email, display_name) values ($1, $2, 'Dana Reyes') returning id`, [o, approverEmail])).rows[0]!.id;
  const other = (await pg.query<{ id: string }>(`insert into portal.people (organization_id, email, display_name) values ($1, $2, 'Lee Park') returning id`, [o, otherEmail])).rows[0]!.id;
  const project = (await pg.query<{ id: string }>(`insert into portal.projects (organization_id, name, approver_person_id) values ($1, $2, $3) returning id`, [o, `${name} course`, approver])).rows[0]!.id;
  await db.rpc('admin_move_to_project_phase', { adminId: ADMIN, projectId: project });
  const list = (await db.rpc<any>('admin_list_deliverables', { adminId: ADMIN, projectId: project })) as any;
  return { org: o, approver, other, project, design: list.deliverables[0].id as string };
}
async function file(orgId: string) {
  return (await pg.query<{ id: string }>(
    `insert into portal.documents (organization_id, folder, display_name, r2_key, size_bytes, content_type, status, uploaded_by_admin, ready_at)
     values ($1, 'from_owner', 'Design document.pdf', $2, 1000, 'application/pdf', 'ready', $3, now()) returning id`,
    [orgId, `key-${Math.random()}`, ADMIN])).rows[0]!.id;
}
const addModule = async (project: string, title: string) =>
  ((await db.rpc<any>('admin_add_deliverable', { adminId: ADMIN, projectId: project, title })) as any[]).find((d) => d.title === title).id as string;
const post = async (o: { org: string }, deliverableId: string) =>
  db.rpc<any[]>('admin_post_round', { adminId: ADMIN, deliverableId, documentId: await file(o.org), now: MON });
const roundOf = async (deliverableId: string, no = 1) =>
  (await pg.query<{ id: string }>(`select id from portal.deliverable_rounds where deliverable_id = $1 and round_no = $2`, [deliverableId, no])).rows[0]!.id;
const decide = (personId: string, roundId: string, outcome: string, comment?: string, now = TUE) =>
  db.rpc<any>('client_decide_round', { personId, roundId, outcome, comment, now });
const refused = async (p: Promise<unknown>, reason: string) => {
  const e = await p.then(() => null, (x) => x);
  expect(e).toBeInstanceOf(DbError);
  expect((e as DbError).reason).toBe(reason);
};
const mine = (personId: string) => db.rpc<any>('client_list_deliverables', { personId });

beforeEach(async () => {
  pg = await freshDatabase();
  db = new PgDb(pg);
  await pg.query(`insert into portal.admins (id, email, role) values ($1, 'owner@trts.example', 'owner')`, [ADMIN]);
});

describe('decisions', () => {
  it('request changes needs a comment, closes the round and hands the deliverable back; the next round is round 2', async () => {
    const a = await org('Harbor Health', 'dana@harbor.example', 'lee@harbor.example');
    await post(a, a.design);
    const r1 = await roundOf(a.design);
    await refused(decide(a.approver, r1, 'changes_requested'), 'comment_required');
    await refused(decide(a.approver, r1, 'changes_requested', '   '), 'comment_required');
    const out = await decide(a.approver, r1, 'changes_requested', 'The audience section needs the nurse managers.');
    expect(out.event).toMatchObject({ outcome: 'changes_requested', title: 'Design document', round: 1, organizationName: 'Harbor Health' });
    const d = out.deliverables[0];
    expect(d.state).toBe('waiting_owner');
    expect(d.rounds[0]).toMatchObject({ frozen: true, decision: { outcome: 'changes_requested' } });
    expect(d.rounds[0].comments).toEqual([expect.objectContaining({ authorKind: 'client', authorName: 'Dana Reyes', body: 'The audience section needs the nurse managers.' })]);
    // the owner posts round 2; it is still an included round
    const second = await post(a, a.design);
    expect(second[0].rounds).toHaveLength(2);
    expect(second[0].rounds[1]).toMatchObject({ roundNo: 2, extra: false, frozen: false, decision: null });
    expect(second[0].state).toBe('in_review');
  });

  it('approve closes the round, approves the deliverable and opens the next one', async () => {
    const a = await org('Harbor Health', 'dana@harbor.example', 'lee@harbor.example');
    const mod = await addModule(a.project, 'Module 1');
    expect((await mine(a.approver)).deliverables[1].state).toBe('locked');
    await post(a, a.design);
    const out = await decide(a.approver, await roundOf(a.design), 'approved');
    expect(out.deliverables[0]).toMatchObject({ state: 'approved' });
    expect(out.deliverables[0].rounds[0]).toMatchObject({ frozen: true, decision: { outcome: 'approved', decidedAt: '2026-12-08T15:00:00+00:00' } });
    expect(out.deliverables[1]).toMatchObject({ id: mod, state: 'waiting_owner' });
    const events = (await pg.query<{ event: string }>(`select event from portal.activity_log where organization_id = $1`, [a.org])).rows.map((r) => r.event);
    expect(events).toContain('round_approved');
  });

  it('only the named approver decides; the rest of the team and other clients cannot', async () => {
    const a = await org('Harbor Health', 'dana@harbor.example', 'lee@harbor.example');
    const b = await org('Pine Camp', 'sam@pine.example', 'kim@pine.example');
    await post(a, a.design);
    const r1 = await roundOf(a.design);
    await refused(decide(a.other, r1, 'approved'), 'not_approver');
    await refused(decide(b.approver, r1, 'approved'), 'not_found');
    await refused(decide(a.approver, r1, 'maybe'), 'invalid_input');
    expect((await mine(a.approver)).isApprover).toBe(true);
    expect((await mine(a.other)).isApprover).toBe(false);
    expect((await mine(a.other)).deliverables[0].state).toBe('in_review');
  });

  it('a decision is final: one per round, nothing changes it, and a closed round cannot be decided again', async () => {
    const a = await org('Harbor Health', 'dana@harbor.example', 'lee@harbor.example');
    await post(a, a.design);
    const r1 = await roundOf(a.design);
    await decide(a.approver, r1, 'changes_requested', 'Please revise.');
    await refused(decide(a.approver, r1, 'approved'), 'round_closed');
    await expect(pg.query(`update portal.decisions set outcome = 'approved'`)).rejects.toThrow();
    await expect(pg.query(`delete from portal.decisions`)).rejects.toThrow();
    await expect(pg.query(`update portal.round_comments set body = 'x'`)).rejects.toThrow();
    await expect(pg.query(`delete from portal.round_comments`)).rejects.toThrow();
    await expect(pg.query(`insert into portal.decisions (organization_id, round_id, outcome, decided_by_person_id) select organization_id, id, 'approved', $1 from portal.deliverable_rounds`, [a.approver])).rejects.toThrow();
  });

  it('round 3 is an extra round and can be approved like any other', async () => {
    const a = await org('Harbor Health', 'dana@harbor.example', 'lee@harbor.example');
    for (const n of [1, 2]) {
      await post(a, a.design);
      await decide(a.approver, await roundOf(a.design, n), 'changes_requested', `Round ${n} notes`);
    }
    const third = await post(a, a.design);
    expect(third[0].rounds[2]).toMatchObject({ roundNo: 3, extra: true });
    const out = await decide(a.approver, await roundOf(a.design, 3), 'approved');
    expect(out.deliverables[0].state).toBe('approved');
  });

  it('the approved round keeps the exact file that was shown, even after the owner posts nothing more', async () => {
    const a = await org('Harbor Health', 'dana@harbor.example', 'lee@harbor.example');
    await post(a, a.design);
    await decide(a.approver, await roundOf(a.design), 'approved');
    const d = (await mine(a.approver)).deliverables[0];
    expect(d.rounds[0].document).toMatchObject({ name: 'Design document.pdf', available: true });
    await expect(pg.query(`update portal.deliverable_rounds set document_id = null, link_url = 'https://x.example'`)).rejects.toThrow();
  });
});

describe('round comments', () => {
  it('anyone on the client team and the owner comment on the open round, in order', async () => {
    const a = await org('Harbor Health', 'dana@harbor.example', 'lee@harbor.example');
    await post(a, a.design);
    const r1 = await roundOf(a.design);
    await db.rpc('client_add_round_comment', { personId: a.other, roundId: r1, body: 'Is the survey data in here?', now: TUE });
    const owner = await db.rpc<any[]>('admin_add_round_comment', { adminId: ADMIN, roundId: r1, body: 'Yes, page 4.', now: '2026-12-08T16:00:00Z' });
    expect(owner[0].rounds[0].comments.map((c: any) => [c.authorKind, c.authorName, c.body])).toEqual([
      ['client', 'Lee Park', 'Is the survey data in here?'],
      ['owner', null, 'Yes, page 4.'],
    ]);
    await refused(db.rpc('client_add_round_comment', { personId: a.other, roundId: r1, body: '  ' }), 'invalid_input');
  });

  it('a closed round takes no comments; another client cannot see or write to a round', async () => {
    const a = await org('Harbor Health', 'dana@harbor.example', 'lee@harbor.example');
    const b = await org('Pine Camp', 'sam@pine.example', 'kim@pine.example');
    await post(a, a.design);
    const r1 = await roundOf(a.design);
    await refused(db.rpc('client_add_round_comment', { personId: b.approver, roundId: r1, body: 'hello' }), 'not_found');
    expect((await mine(b.approver)).deliverables[0].rounds).toEqual([]);
    await decide(a.approver, r1, 'approved');
    await refused(db.rpc('client_add_round_comment', { personId: a.other, roundId: r1, body: 'late' }), 'round_closed');
    await refused(db.rpc('admin_add_round_comment', { adminId: ADMIN, roundId: r1, body: 'late' }), 'round_closed');
  });

  it('only an active admin can comment as the owner; a deactivated client person cannot act', async () => {
    const a = await org('Harbor Health', 'dana@harbor.example', 'lee@harbor.example');
    await post(a, a.design);
    const r1 = await roundOf(a.design);
    await refused(db.rpc('admin_add_round_comment', { adminId: '00000000-0000-4000-8000-0000000000ff', roundId: r1, body: 'hi' }), 'forbidden');
    await pg.query(`update portal.people set active = false where id = $1`, [a.approver]);
    await refused(decide(a.approver, r1, 'approved'), 'not_found');
  });
});
