import { PGlite } from '@electric-sql/pglite';
import { beforeEach, describe, expect, it } from 'vitest';
import { DbError } from '../src/lib/db';
import { freshDatabase, PgDb } from './pgDb';

// Deliverable rounds (migration 0049), tested on the real migrations in an in-memory Postgres.

const ADMIN = '00000000-0000-4000-8000-000000000001';
// A Monday, 10:00 in US Eastern.
const MON = '2026-12-07T15:00:00Z';

let pg: PGlite;
let db: PgDb;

async function org(name: string, email: string) {
  const o = (await pg.query<{ id: string }>(`insert into portal.organizations (name, people_limit) values ($1, 3) returning id`, [name])).rows[0]!.id;
  const person = (await pg.query<{ id: string }>(`insert into portal.people (organization_id, email, display_name) values ($1, $2, 'Dana') returning id`, [o, email])).rows[0]!.id;
  const project = (await pg.query<{ id: string }>(`insert into portal.projects (organization_id, name) values ($1, $2) returning id`, [o, `${name} course`])).rows[0]!.id;
  await db.rpc('admin_move_to_project_phase', { adminId: ADMIN, projectId: project });
  const list = (await db.rpc<any>('admin_list_deliverables', { adminId: ADMIN, projectId: project })) as any;
  return { org: o, person, project, design: list.deliverables[0].id as string };
}
async function file(orgId: string, over: { folder?: string; status?: string; name?: string } = {}) {
  const k = Math.random().toString(36).slice(2);
  const r = await pg.query<{ id: string }>(
    `insert into portal.documents (organization_id, folder, display_name, r2_key, size_bytes, content_type, status, uploaded_by_admin, ready_at)
     values ($1, $2, $3, $4, 1000, 'application/pdf', $5, $6, now()) returning id`,
    [orgId, over.folder ?? 'from_owner', over.name ?? 'Design document v1.pdf', `key-${k}`, over.status ?? 'ready', ADMIN],
  );
  return r.rows[0]!.id;
}
const addModule = async (project: string, title: string, isFinal = false) =>
  ((await db.rpc<any>('admin_add_deliverable', { adminId: ADMIN, projectId: project, title, isFinal })) as any[]).find((d) => d.title === title).id as string;
const post = (deliverableId: string, extra: Record<string, unknown> = {}) =>
  db.rpc<any[]>('admin_post_round', { adminId: ADMIN, deliverableId, now: MON, ...extra });
const refused = async (p: Promise<unknown>, reason: string) => {
  const e = await p.then(() => null, (x) => x);
  expect(e).toBeInstanceOf(DbError);
  expect((e as DbError).reason).toBe(reason);
};
const byId = (list: any[], id: string) => list.find((d) => d.id === id);
/** What 0050 will do on "Request changes": freeze the open round and hand the deliverable back. */
const handBack = async (deliverableId: string) => {
  await pg.query(`update portal.deliverable_rounds set frozen_at = now() where deliverable_id = $1 and frozen_at is null`, [deliverableId]);
  await pg.query(`update portal.deliverables set status = 'waiting_owner' where id = $1`, [deliverableId]);
};

beforeEach(async () => {
  pg = await freshDatabase();
  db = new PgDb(pg);
  await pg.query(`insert into portal.admins (id, email, role) values ($1, 'owner@trts.example', 'owner')`, [ADMIN]);
});

describe('rounds', () => {
  it('posting a file hands the deliverable to the client, with a due date 5 business days out', async () => {
    const a = await org('Harbor Health', 'dana@harbor.example');
    const doc = await file(a.org);
    const list = await post(a.design, { documentId: doc, note: 'Please read the audience section first.' });
    const d = byId(list, a.design);
    expect(d.state).toBe('in_review');
    expect(d.includedRounds).toBe(2);
    expect(d.rounds).toHaveLength(1);
    expect(d.rounds[0]).toMatchObject({ roundNo: 1, extra: false, dueOn: '2026-12-14', note: 'Please read the audience section first.', frozen: false, linkUrl: null });
    expect(d.rounds[0].document).toMatchObject({ id: doc, name: 'Design document v1.pdf', available: true });
    const events = (await pg.query<{ event: string }>(`select event from portal.activity_log where organization_id = $1`, [a.org])).rows.map((r) => r.event);
    expect(events).toContain('round_posted');
  });

  it('it is the client\'s turn, a locked or approved deliverable cannot be posted, and the phase must be Project', async () => {
    const a = await org('Harbor Health', 'dana@harbor.example');
    const mod = await addModule(a.project, 'Module 1');
    const doc = await file(a.org);
    await refused(post(mod, { documentId: doc }), 'deliverable_locked');
    await post(a.design, { documentId: doc });
    await refused(post(a.design, { documentId: await file(a.org) }), 'not_your_turn');
    await pg.query(`update portal.deliverables set status = 'approved', approved_at = now() where id = $1`, [a.design]);
    await refused(post(a.design, { documentId: await file(a.org) }), 'already_approved');
    // the next deliverable is open now
    expect(byId(await post(mod, { documentId: await file(a.org, { name: 'Module 1.pdf' }) }), mod).state).toBe('in_review');
    await pg.query(`update portal.projects set phase = 'closed' where id = $1`, [a.project]);
    await refused(post(mod, { documentId: await file(a.org) }), 'wrong_phase');
  });

  it('a link is only for the final delivery; one source exactly; https only', async () => {
    const a = await org('Harbor Health', 'dana@harbor.example');
    const mod = await addModule(a.project, 'Module 1');
    const fin = await addModule(a.project, 'Final delivery', true);
    await pg.query(`update portal.deliverables set status = 'approved', approved_at = now() where id = $1`, [a.design]);
    const doc = await file(a.org);
    await refused(post(mod, { linkUrl: 'https://lms.example/course' }), 'link_not_allowed');
    await pg.query(`update portal.deliverables set status = 'approved', approved_at = now() where id = $1`, [mod]);
    await refused(post(fin, {}), 'invalid_input');
    await refused(post(fin, { documentId: doc, linkUrl: 'https://lms.example/course' }), 'invalid_input');
    await refused(post(fin, { linkUrl: 'http://lms.example/course' }), 'invalid_input');
    const d = byId(await post(fin, { linkUrl: 'https://lms.example/course' }), fin);
    expect(d.rounds[0]).toMatchObject({ linkUrl: 'https://lms.example/course', document: null });
  });

  it('the file must be a ready From Saige file of the same client', async () => {
    const a = await org('Harbor Health', 'dana@harbor.example');
    const b = await org('Pine Camp', 'sam@pine.example');
    await refused(post(a.design, { documentId: await file(b.org) }), 'not_found');
    await refused(post(a.design, { documentId: await file(a.org, { folder: 'from_client' }) }), 'not_found');
    await refused(post(a.design, { documentId: await file(a.org, { status: 'pending' }) }), 'not_found');
    await refused(post(a.design, { documentId: '00000000-0000-4000-8000-0000000000ee' }), 'not_found');
    expect(byId(await post(a.design, { documentId: await file(a.org) }), a.design).state).toBe('in_review');
  });

  it('round 3 is an extra round with the default of 2 included', async () => {
    const a = await org('Harbor Health', 'dana@harbor.example');
    for (const n of [1, 2, 3]) {
      const list = await post(a.design, { documentId: await file(a.org, { name: `v${n}.pdf` }) });
      expect(byId(list, a.design).rounds[n - 1]).toMatchObject({ roundNo: n, extra: n > 2 });
      await handBack(a.design);
    }
    const l = ((await db.rpc<any>('admin_list_deliverables', { adminId: ADMIN, projectId: a.project })) as any).deliverables;
    expect(l[0].rounds.map((r: any) => [r.roundNo, r.extra, r.frozen])).toEqual([[1, false, true], [2, false, true], [3, true, true]]);
  });

  it('rounds are never edited or deleted; freezing happens once', async () => {
    const a = await org('Harbor Health', 'dana@harbor.example');
    await post(a.design, { documentId: await file(a.org) });
    const edit = (sql: string) => pg.query(sql).then(() => null, (e: any) => e.message as string);
    expect(await edit(`update portal.deliverable_rounds set note = 'changed'`)).toContain('append_only');
    expect(await edit(`update portal.deliverable_rounds set due_on = '2030-01-01'`)).toContain('append_only');
    expect(await edit(`delete from portal.deliverable_rounds`)).toContain('append_only');
    expect(await edit(`update portal.deliverable_rounds set frozen_at = now()`)).toBeNull();
    expect(await edit(`update portal.deliverable_rounds set frozen_at = null`)).toContain('append_only');
    expect(await edit(`update portal.deliverable_rounds set frozen_at = now()`)).toContain('append_only');
  });

  it('a deliverable with a round cannot be removed or have its final flag changed; its file cannot be removed', async () => {
    const a = await org('Harbor Health', 'dana@harbor.example');
    const mod = await addModule(a.project, 'Module 1');
    await pg.query(`update portal.deliverables set status = 'approved', approved_at = now() where id = $1`, [a.design]);
    const doc = await file(a.org);
    await post(mod, { documentId: doc });
    await handBack(mod); // back with the owner, round 1 stays on record
    await refused(db.rpc('admin_remove_deliverable', { adminId: ADMIN, deliverableId: mod }), 'has_rounds');
    await refused(db.rpc('admin_update_deliverable', { adminId: ADMIN, deliverableId: mod, isFinal: true }), 'has_rounds');
    expect((await db.rpc<any[]>('admin_update_deliverable', { adminId: ADMIN, deliverableId: mod, title: 'Course build' }))[1].title).toBe('Course build');
    await refused(db.rpc('admin_remove_document', { adminId: ADMIN, documentId: doc }), 'file_in_use');
    const other = await file(a.org, { name: 'Unused.pdf' });
    expect(await db.rpc('admin_remove_document', { adminId: ADMIN, documentId: other })).toMatchObject({ ok: true });
  });

  it('the client sees the round and its file; another client sees nothing of it', async () => {
    const a = await org('Harbor Health', 'dana@harbor.example');
    const b = await org('Pine Camp', 'sam@pine.example');
    const doc = await file(a.org);
    await post(a.design, { documentId: doc, note: 'Start with the audience section.' });
    const mine = (await db.rpc<any>('client_list_deliverables', { personId: a.person })) as any;
    expect(mine.deliverables[0]).toMatchObject({ state: 'in_review', includedRounds: 2 });
    expect(mine.deliverables[0].rounds[0]).toMatchObject({ roundNo: 1, note: 'Start with the audience section.', document: { id: doc } });
    const theirs = (await db.rpc<any>('client_list_deliverables', { personId: b.person })) as any;
    expect(theirs.deliverables[0].rounds).toEqual([]);
    expect(JSON.stringify(theirs)).not.toContain('Design document v1.pdf');
  });

  it('a first look is recorded once per person and logged once; other clients and unknown rounds are refused', async () => {
    const a = await org('Harbor Health', 'dana@harbor.example');
    const b = await org('Pine Camp', 'sam@pine.example');
    const lee = (await pg.query<{ id: string }>(`insert into portal.people (organization_id, email, display_name) values ($1, 'lee@harbor.example', 'Lee') returning id`, [a.org])).rows[0]!.id;
    const list = await post(a.design, { documentId: await file(a.org) });
    const round = byId(list, a.design).rounds[0].id as string;
    await db.rpc('client_mark_round_viewed', { personId: a.person, roundId: round, now: MON });
    await db.rpc('client_mark_round_viewed', { personId: a.person, roundId: round, now: '2026-12-08T15:00:00Z' });
    await db.rpc('client_mark_round_viewed', { personId: lee, roundId: round, now: '2026-12-09T15:00:00Z' });
    const views = await pg.query(`select 1 from portal.round_views where round_id = $1`, [round]);
    expect(views.rows).toHaveLength(2);
    const logged = await pg.query(`select 1 from portal.activity_log where event = 'round_viewed' and organization_id = $1`, [a.org]);
    expect(logged.rows).toHaveLength(2);
    const l = ((await db.rpc<any>('admin_list_deliverables', { adminId: ADMIN, projectId: a.project })) as any).deliverables;
    expect(l[0].rounds[0].firstViewedAt).toMatch(/^2026-12-07/);
    await refused(db.rpc('client_mark_round_viewed', { personId: b.person, roundId: round }), 'not_found');
    await refused(db.rpc('client_mark_round_viewed', { personId: a.person, roundId: '00000000-0000-4000-8000-0000000000ee' }), 'not_found');
    await pg.query(`update portal.people set active = false where id = $1`, [lee]);
    await refused(db.rpc('client_mark_round_viewed', { personId: lee, roundId: round }), 'not_found');
  });

  it('only an active admin can post', async () => {
    const a = await org('Harbor Health', 'dana@harbor.example');
    await refused(db.rpc('admin_post_round', { adminId: '00000000-0000-4000-8000-0000000000ff', deliverableId: a.design, documentId: await file(a.org) }), 'forbidden');
  });
});
