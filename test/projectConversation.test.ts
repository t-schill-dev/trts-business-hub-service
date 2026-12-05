import { PGlite } from '@electric-sql/pglite';
import { beforeEach, describe, expect, it } from 'vitest';
import { DbError } from '../src/lib/db';
import { freshDatabase, PgDb } from './pgDb';

// Project conversation (migration 0051), on the real migrations in an in-memory Postgres.
const ADMIN = '00000000-0000-4000-8000-000000000001';
let pg: PGlite;
let db: PgDb;

async function org(name: string, email: string, onboarding = false) {
  const o = (await pg.query<{ id: string }>(`insert into portal.organizations (name, people_limit) values ($1, 3) returning id`, [name])).rows[0]!.id;
  const person = (await pg.query<{ id: string }>(`insert into portal.people (organization_id, email, display_name) values ($1, $2, $3) returning id`, [o, email, `${name} person`])).rows[0]!.id;
  const project = (await pg.query<{ id: string }>(`insert into portal.projects (organization_id, name) values ($1, $2) returning id`, [o, `${name} course`])).rows[0]!.id;
  void onboarding;
  return { org: o, person, project };
}
const refused = async (p: Promise<unknown>, reason: string) => {
  const e = await p.then(() => null, (x) => x);
  expect(e).toBeInstanceOf(DbError);
  expect((e as DbError).reason).toBe(reason);
};

beforeEach(async () => {
  pg = await freshDatabase();
  db = new PgDb(pg);
  await pg.query(`insert into portal.admins (id, email, role) values ($1, 'owner@trts.example', 'owner')`, [ADMIN]);
});

describe('project conversation', () => {
  it('the client team and the owner write to one conversation, in order', async () => {
    const a = await org('Harbor', 'dana@harbor.example');
    await db.rpc('client_add_project_comment', { personId: a.person, body: 'When is the kickoff?', now: '2026-12-08T15:00:00Z' });
    const out = await db.rpc<any>('admin_add_project_comment', { adminId: ADMIN, projectId: a.project, body: 'Tuesday at 10.', now: '2026-12-08T16:00:00Z' });
    expect(out.comments.map((c: any) => [c.authorKind, c.authorName, c.body])).toEqual([
      ['client', 'Harbor person', 'When is the kickoff?'],
      ['owner', null, 'Tuesday at 10.'],
    ]);
    expect((await db.rpc<any>('client_list_project_comments', { personId: a.person })).comments).toHaveLength(2);
    expect((await db.rpc<any>('admin_list_project_comments', { adminId: ADMIN, projectId: a.project })).comments).toHaveLength(2);
    const events = (await pg.query<{ event: string }>(`select event from portal.activity_log where organization_id = $1`, [a.org])).rows.map((r) => r.event);
    expect(events.filter((e) => e === 'comment_added')).toHaveLength(2);
  });

  it('a client never sees another client\'s conversation', async () => {
    const a = await org('Harbor', 'dana@harbor.example');
    const b = await org('Pine', 'sam@pine.example');
    await db.rpc('client_add_project_comment', { personId: a.person, body: 'Private to Harbor' });
    expect((await db.rpc<any>('client_list_project_comments', { personId: b.person })).comments).toEqual([]);
    await db.rpc('client_add_project_comment', { personId: b.person, body: 'Pine here' });
    expect((await db.rpc<any>('client_list_project_comments', { personId: a.person })).comments.map((c: any) => c.body)).toEqual(['Private to Harbor']);
  });

  it('refuses empty or oversized messages, a closed project, a deactivated person and a non-admin', async () => {
    const a = await org('Harbor', 'dana@harbor.example');
    await refused(db.rpc('client_add_project_comment', { personId: a.person, body: '   ' }), 'invalid_input');
    await refused(db.rpc('client_add_project_comment', { personId: a.person, body: 'x'.repeat(4001) }), 'invalid_input');
    await refused(db.rpc('admin_add_project_comment', { adminId: '00000000-0000-4000-8000-0000000000ff', projectId: a.project, body: 'hi' }), 'forbidden');
    await refused(db.rpc('admin_list_project_comments', { adminId: '00000000-0000-4000-8000-0000000000ff', projectId: a.project }), 'forbidden');
    await pg.query(`update portal.projects set phase = 'closed' where id = $1`, [a.project]);
    await refused(db.rpc('client_add_project_comment', { personId: a.person, body: 'late' }), 'wrong_phase');
    await refused(db.rpc('admin_add_project_comment', { adminId: ADMIN, projectId: a.project, body: 'late' }), 'wrong_phase');
    await pg.query(`update portal.people set active = false where id = $1`, [a.person]);
    await refused(db.rpc('client_add_project_comment', { personId: a.person, body: 'hi' }), 'not_found');
  });

  it('messages cannot be edited or deleted', async () => {
    const a = await org('Harbor', 'dana@harbor.example');
    await db.rpc('client_add_project_comment', { personId: a.person, body: 'Hello' });
    await expect(pg.query(`update portal.project_comments set body = 'x'`)).rejects.toThrow();
    await expect(pg.query(`delete from portal.project_comments`)).rejects.toThrow();
  });
});
