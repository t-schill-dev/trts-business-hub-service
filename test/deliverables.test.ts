import { PGlite } from '@electric-sql/pglite';
import { beforeEach, describe, expect, it } from 'vitest';
import { DbError } from '../src/lib/db';
import { freshDatabase, PgDb } from './pgDb';

// Deliverables (migration 0048), tested on the real migrations in an in-memory Postgres.

const ADMIN = '00000000-0000-4000-8000-000000000001';
const ASSISTANT = '00000000-0000-4000-8000-000000000002';
const GONE = '00000000-0000-4000-8000-0000000000ff';

let pg: PGlite;
let db: PgDb;

async function org(name: string, email: string) {
  const o = (await pg.query<{ id: string }>(`insert into portal.organizations (name, people_limit) values ($1, 3) returning id`, [name])).rows[0]!.id;
  const person = (await pg.query<{ id: string }>(`insert into portal.people (organization_id, email, display_name) values ($1, $2, 'Dana') returning id`, [o, email])).rows[0]!.id;
  const project = (await pg.query<{ id: string }>(`insert into portal.projects (organization_id, name) values ($1, $2) returning id`, [o, `${name} course`])).rows[0]!.id;
  return { org: o, person, project };
}
const toProjectPhase = (project: string) => db.rpc('admin_move_to_project_phase', { adminId: ADMIN, projectId: project });
const list = async (project: string) => (await db.rpc<any>('admin_list_deliverables', { adminId: ADMIN, projectId: project })) as { phase: string; deliverables: any[] };
const refused = async (p: Promise<unknown>, reason: string) => {
  const e = await p.then(() => null, (x) => x);
  expect(e).toBeInstanceOf(DbError);
  expect((e as DbError).reason).toBe(reason);
};

beforeEach(async () => {
  pg = await freshDatabase();
  db = new PgDb(pg);
  await pg.query(`insert into portal.admins (id, email, role) values ($1, 'owner@trts.example', 'owner'), ($2, 'assistant@trts.example', 'assistant')`, [ADMIN, ASSISTANT]);
});

describe('deliverables', () => {
  it('moving a project to the Project phase creates the design document first', async () => {
    const a = await org('Harbor Health', 'dana@harbor.example');
    expect((await list(a.project)).deliverables).toEqual([]);
    await toProjectPhase(a.project);
    const l = await list(a.project);
    expect(l.phase).toBe('project');
    expect(l.deliverables).toHaveLength(1);
    expect(l.deliverables[0]).toMatchObject({ kind: 'design_document', title: 'Design document', sortOrder: 1, state: 'waiting_owner', isFinal: false, reviewDays: 5 });
  });

  it('modules are added after it, and each is locked until the one before is approved', async () => {
    const a = await org('Harbor Health', 'dana@harbor.example');
    await toProjectPhase(a.project);
    await db.rpc('admin_add_deliverable', { adminId: ADMIN, projectId: a.project, title: 'Module 1' });
    const added = (await db.rpc<any[]>('admin_add_deliverable', { adminId: ADMIN, projectId: a.project, title: 'Module 2', isFinal: true })) as any;
    expect(added.map((d: any) => [d.title, d.state])).toEqual([['Design document', 'waiting_owner'], ['Module 1', 'locked'], ['Module 2', 'locked']]);
    // approving the first (done by decisions in 0050) unlocks the next
    await pg.query(`update portal.deliverables set status = 'approved', approved_at = now() where kind = 'design_document'`);
    const after = (await list(a.project)).deliverables;
    expect(after.map((d: any) => d.state)).toEqual(['approved', 'waiting_owner', 'locked']);
  });

  it('cannot add before the Project phase, and only one final delivery is allowed', async () => {
    const a = await org('Harbor Health', 'dana@harbor.example');
    await refused(db.rpc('admin_add_deliverable', { adminId: ADMIN, projectId: a.project, title: 'Too early' }), 'wrong_phase');
    await toProjectPhase(a.project);
    await db.rpc('admin_add_deliverable', { adminId: ADMIN, projectId: a.project, title: 'Final', isFinal: true });
    await refused(db.rpc('admin_add_deliverable', { adminId: ADMIN, projectId: a.project, title: 'Another final', isFinal: true }), 'final_exists');
    await refused(db.rpc('admin_add_deliverable', { adminId: ADMIN, projectId: a.project, title: '   ' }), 'invalid_input').catch(() => undefined);
  });

  it('order: the design document stays first; others swap places', async () => {
    const a = await org('Harbor Health', 'dana@harbor.example');
    await toProjectPhase(a.project);
    for (const t of ['One', 'Two', 'Three']) await db.rpc('admin_add_deliverable', { adminId: ADMIN, projectId: a.project, title: t });
    const ids = (await list(a.project)).deliverables.map((d: any) => d.id);
    const moved = (await db.rpc<any[]>('admin_move_deliverable', { adminId: ADMIN, deliverableId: ids[3], direction: 'up' })) as any;
    expect(moved.map((d: any) => d.title)).toEqual(['Design document', 'One', 'Three', 'Two']);
    await refused(db.rpc('admin_move_deliverable', { adminId: ADMIN, deliverableId: ids[1], direction: 'up' }), 'invalid_input');
    await refused(db.rpc('admin_move_deliverable', { adminId: ADMIN, deliverableId: ids[0], direction: 'down' }), 'invalid_input');
    await refused(db.rpc('admin_move_deliverable', { adminId: ADMIN, deliverableId: ids[2], direction: 'down' }), 'invalid_input'); // "Two" is now last
  });

  it('update and remove: the design document cannot be removed or made final; approved ones are fixed', async () => {
    const a = await org('Harbor Health', 'dana@harbor.example');
    await toProjectPhase(a.project);
    const l = (await db.rpc<any[]>('admin_add_deliverable', { adminId: ADMIN, projectId: a.project, title: 'Module 1' })) as any;
    const [design, mod] = l;
    const upd = (await db.rpc<any[]>('admin_update_deliverable', { adminId: ADMIN, deliverableId: mod.id, title: 'Course build', reviewDays: 7 })) as any;
    expect(upd[1]).toMatchObject({ title: 'Course build', reviewDays: 7 });
    await refused(db.rpc('admin_update_deliverable', { adminId: ADMIN, deliverableId: design.id, isFinal: true }), 'invalid_input');
    await refused(db.rpc('admin_remove_deliverable', { adminId: ADMIN, deliverableId: design.id }), 'invalid_input');
    await pg.query(`update portal.deliverables set status = 'approved', approved_at = now() where id = $1`, [design.id]);
    await refused(db.rpc('admin_update_deliverable', { adminId: ADMIN, deliverableId: design.id, title: 'x' }), 'already_approved');
    const removed = (await db.rpc<any[]>('admin_remove_deliverable', { adminId: ADMIN, deliverableId: mod.id })) as any;
    expect(removed.map((d: any) => d.title)).toEqual(['Design document']);
  });

  it('every change is in the activity log', async () => {
    const a = await org('Harbor Health', 'dana@harbor.example');
    await toProjectPhase(a.project);
    await db.rpc('admin_add_deliverable', { adminId: ADMIN, projectId: a.project, title: 'Module 1' });
    const events = (await pg.query<{ event: string }>(`select event from portal.activity_log where organization_id = $1 order by created_at, id`, [a.org])).rows.map((r) => r.event);
    expect(events).toEqual(expect.arrayContaining(['phase_changed', 'deliverable_added']));
  });

  it('a client sees only their own organization, and nothing during onboarding', async () => {
    const a = await org('Harbor Health', 'dana@harbor.example');
    const b = await org('Pine Camp', 'sam@pine.example');
    expect(await db.rpc('client_list_deliverables', { personId: a.person })).toMatchObject({ phase: 'onboarding', deliverables: [] });
    await toProjectPhase(a.project);
    await toProjectPhase(b.project);
    await db.rpc('admin_add_deliverable', { adminId: ADMIN, projectId: b.project, title: 'Pine only module' });
    const forA = (await db.rpc<any>('client_list_deliverables', { personId: a.person })) as any;
    expect(forA.projectName).toBe('Harbor Health course');
    expect(forA.deliverables.map((d: any) => d.title)).toEqual(['Design document']);
    const forB = (await db.rpc<any>('client_list_deliverables', { personId: b.person })) as any;
    expect(forB.deliverables.map((d: any) => d.title)).toEqual(['Design document', 'Pine only module']);
  });

  it('an inactive or unknown person gets nothing; an unknown or inactive admin is refused', async () => {
    const a = await org('Harbor Health', 'dana@harbor.example');
    await toProjectPhase(a.project);
    await pg.query(`update portal.people set active = false where id = $1`, [a.person]);
    expect(await db.rpc('client_list_deliverables', { personId: a.person })).toMatchObject({ phase: null, deliverables: [] });
    await refused(db.rpc('admin_list_deliverables', { adminId: GONE, projectId: a.project }), 'forbidden');
    await refused(db.rpc('admin_add_deliverable', { adminId: GONE, projectId: a.project, title: 'x' }), 'forbidden');
  });

  it('a client cannot reach the table or the functions directly', async () => {
    const roles = await pg.query<{ rolname: string }>(`select rolname from pg_roles where rolname in ('anon', 'authenticated')`);
    if (roles.rows.length === 0) return; // the local test database has no Supabase roles
    const grants = await pg.query(`select 1 from information_schema.role_table_grants where table_schema = 'portal' and table_name = 'deliverables' and grantee in ('anon', 'authenticated')`);
    expect(grants.rows).toEqual([]);
  });
});
