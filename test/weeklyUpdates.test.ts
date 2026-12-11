import { PGlite } from '@electric-sql/pglite';
import { beforeEach, describe, expect, it } from 'vitest';
import { DbError } from '../src/lib/db';
import { setup } from './helpers';
import { freshDatabase, PgDb } from './pgDb';

// "This week" note (migration 0054): database rules and the API doors.
const owner = 'owner@trts.example';
const assistant = 'assistant@trts.example';
const ADMIN = '00000000-0000-4000-8000-000000000001';
const ASSISTANT_ID = '00000000-0000-4000-8000-000000000002';
const admin = { Cookie: `trts_session=tok:user-${owner}:aal2` };
const asst = { Cookie: `trts_session=tok:user-${assistant}:aal2` };
const as = (email: string) => ({ Cookie: `trts_session=tok:user-${email}:aal1` });
let pg: PGlite;
let db: PgDb;
let ctx: ReturnType<typeof setup>;
const json = async (res: Response) => (await res.json()) as any;
const refused = async (p: Promise<unknown>, reason: string) => {
  const e = await p.then(() => null, (x) => x);
  expect(e).toBeInstanceOf(DbError);
  expect((e as DbError).reason).toBe(reason);
};
async function seed(name: string) {
  const o = (await pg.query<{ id: string }>(`insert into portal.organizations (name, people_limit) values ($1, 3) returning id`, [name])).rows[0]!.id;
  const email = `dana@${name}.example`;
  const person = (await pg.query<{ id: string }>(`insert into portal.people (organization_id, email, display_name) values ($1, $2, $3) returning id`, [o, email, name])).rows[0]!.id;
  const project = (await pg.query<{ id: string }>(`insert into portal.projects (organization_id, name, phase) values ($1, $2, 'project') returning id`, [o, `${name} course`])).rows[0]!.id;
  ctx.directory.people.push({ id: person, organizationId: o, authUserId: `user-${email}`, email, displayName: name });
  return { org: o, person, project, email };
}
const publish = (project: string, extra: Record<string, unknown> = {}) =>
  db.rpc<any>('admin_publish_weekly_update', { adminId: ADMIN, projectId: project, summary: 'Module 1 is in review.', now: '2026-12-08T15:00:00Z', ...extra });
const send = (method: string, path: string, data: unknown, headers: Record<string, string>) =>
  ctx.call(path, { method, headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(data) });

beforeEach(async () => {
  pg = await freshDatabase();
  db = new PgDb(pg);
  await pg.query(`insert into portal.admins (id, email, role) values ($1, $2, 'owner'), ($3, $4, 'assistant')`, [ADMIN, owner, ASSISTANT_ID, assistant]);
  ctx = setup({ db });
  ctx.directory.admins.push({ id: ADMIN, authUserId: `user-${owner}`, email: owner, role: 'owner' }, { id: ASSISTANT_ID, authUserId: `user-${assistant}`, email: assistant, role: 'assistant' });
  ctx.auth.verifiedFactors.set(`user-${owner}`, 'factor-1');
  ctx.auth.verifiedFactors.set(`user-${assistant}`, 'factor-2');
});

describe('weekly updates (database)', () => {
  it('publishes newest first; only the summary is required; the action is logged', async () => {
    const a = await seed('harbor');
    expect((await db.rpc<any>('client_list_weekly_updates', { personId: a.person })).updates).toEqual([]);
    await publish(a.project, { summary: 'First', now: '2026-12-01T15:00:00Z' });
    const out = await publish(a.project, { summary: 'Second', progress: 'Half done', nextMilestone: 'Module 2 review', decisionsNeeded: 'Pick a title', now: '2026-12-08T15:00:00Z' });
    expect(out.updates.map((u: any) => u.summary)).toEqual(['Second', 'First']);
    expect(out.updates[0]).toMatchObject({ progress: 'Half done', nextMilestone: 'Module 2 review', decisionsNeeded: 'Pick a title' });
    expect(out.updates[1]).toMatchObject({ progress: '', nextMilestone: '', decisionsNeeded: '' });
    const ev = (await pg.query<{ event: string }>(`select event from portal.activity_log where organization_id = $1`, [a.org])).rows.map((r) => r.event);
    expect(ev.filter((e) => e === 'weekly_update_published')).toHaveLength(2);
  });

  it('is append-only, and refuses an empty summary, a non-admin, an unknown or closed project', async () => {
    const a = await seed('harbor');
    await publish(a.project);
    await expect(pg.query(`update portal.weekly_updates set summary = 'changed'`)).rejects.toThrow();
    await expect(pg.query(`delete from portal.weekly_updates`)).rejects.toThrow();
    await refused(publish(a.project, { summary: '  ' }), 'invalid_input');
    await refused(db.rpc('admin_publish_weekly_update', { adminId: '00000000-0000-4000-8000-0000000000ff', projectId: a.project, summary: 'x' }), 'forbidden');
    await refused(publish('00000000-0000-4000-8000-0000000000ff'), 'not_found');
    await pg.query(`update portal.projects set phase = 'closed' where id = $1`, [a.project]);
    await refused(publish(a.project), 'wrong_phase');
  });

  it('a client sees only their own organization\'s notes', async () => {
    const a = await seed('harbor');
    const b = await seed('pine');
    await publish(a.project, { summary: 'Harbor note' });
    await publish(b.project, { summary: 'Pine note' });
    expect((await db.rpc<any>('client_list_weekly_updates', { personId: a.person })).updates.map((u: any) => u.summary)).toEqual(['Harbor note']);
    expect((await db.rpc<any>('client_list_weekly_updates', { personId: b.person })).updates.map((u: any) => u.summary)).toEqual(['Pine note']);
    expect(((await pg.query<{ rowsecurity: boolean }>(`select rowsecurity from pg_tables where schemaname = 'portal' and tablename = 'weekly_updates'`)).rows[0]!).rowsecurity).toBe(true);
  });
});

describe('weekly updates (API)', () => {
  it('the owner publishes, the client reads, the assistant reads but cannot publish', async () => {
    const a = await seed('harbor');
    const b = await seed('pine');
    const made = await send('POST', `/api/admin/projects/${a.project}/weekly-updates`, { summary: 'On track', nextMilestone: 'Review on Friday' }, admin);
    expect(made.status).toBe(201);
    expect((await json(made)).updates[0]).toMatchObject({ summary: 'On track', nextMilestone: 'Review on Friday', progress: '' });
    expect((await json(await ctx.call('/api/me/weekly-updates', { headers: as(a.email) }))).updates).toHaveLength(1);
    expect((await json(await ctx.call('/api/me/weekly-updates', { headers: as(b.email) }))).updates).toEqual([]);
    expect((await ctx.call(`/api/admin/projects/${a.project}/weekly-updates`, { headers: asst })).status).toBe(200);
    expect((await send('POST', `/api/admin/projects/${a.project}/weekly-updates`, { summary: 'No' }, asst)).status).toBe(403);
    expect((await send('POST', `/api/admin/projects/${a.project}/weekly-updates`, { summary: '' }, admin)).status).toBe(400);
    expect((await ctx.call(`/api/admin/projects/${a.project}/weekly-updates`, { headers: as(a.email) })).status).toBeGreaterThanOrEqual(401);
    expect((await ctx.call('/api/me/weekly-updates')).status).toBe(401);
  });
});
