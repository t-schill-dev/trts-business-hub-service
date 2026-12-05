import { PGlite } from '@electric-sql/pglite';
import { beforeEach, describe, expect, it } from 'vitest';
import { setup } from './helpers';
import { freshDatabase, PgDb } from './pgDb';

// Requirements API (Phase 6b): a client sees only their own organization, only the named approver approves,
// the owner triages, the assistant reads.
const owner = 'owner@trts.example';
const assistant = 'assistant@trts.example';
const ADMIN_ID = '00000000-0000-4000-8000-000000000001';
const ASSISTANT_ID = '00000000-0000-4000-8000-000000000002';
const admin = { Cookie: `trts_session=tok:user-${owner}:aal2` };
const asst = { Cookie: `trts_session=tok:user-${assistant}:aal2` };
const as = (email: string) => ({ Cookie: `trts_session=tok:user-${email}:aal1` });
let pg: PGlite;
let ctx: ReturnType<typeof setup>;
const json = async (res: Response) => (await res.json()) as any;

async function seed(name: string) {
  const o = (await pg.query<{ id: string }>(`insert into portal.organizations (name, people_limit) values ($1, 4) returning id`, [name])).rows[0]!.id;
  const mk = async (email: string, display: string) => {
    const id = (await pg.query<{ id: string }>(`insert into portal.people (organization_id, email, display_name) values ($1, $2, $3) returning id`, [o, email, display])).rows[0]!.id;
    ctx.directory.people.push({ id, organizationId: o, authUserId: `user-${email}`, email, displayName: display });
    return id;
  };
  const approver = await mk(`approver@${name}.example`, `${name} Approver`);
  const member = await mk(`member@${name}.example`, `${name} Member`);
  await pg.query(`insert into portal.projects (organization_id, name, phase, approver_person_id) values ($1, $2, 'project', $3)`, [o, `${name} course`, approver]);
  return { org: o, approver: `approver@${name}.example`, member: `member@${name}.example` };
}
const send = (method: string, path: string, data: unknown, headers: Record<string, string>) =>
  ctx.call(path, { method, headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(data) });

beforeEach(async () => {
  pg = await freshDatabase();
  await pg.query(`insert into portal.admins (id, email, role) values ($1, $2, 'owner'), ($3, $4, 'assistant')`, [ADMIN_ID, owner, ASSISTANT_ID, assistant]);
  ctx = setup({ db: new PgDb(pg) });
  ctx.directory.admins.push({ id: ADMIN_ID, authUserId: `user-${owner}`, email: owner, role: 'owner' }, { id: ASSISTANT_ID, authUserId: `user-${assistant}`, email: assistant, role: 'assistant' });
  ctx.auth.verifiedFactors.set(`user-${owner}`, 'factor-1');
  ctx.auth.verifiedFactors.set(`user-${assistant}`, 'factor-2');
});

describe('requirements API', () => {
  it('full path: add, triage to CR-1, team member cannot approve, named approver can', async () => {
    const a = await seed('harbor');
    const made = await send('POST', '/api/me/requirements', { body: 'A glossary page', links: ['https://example.org/spec'] }, as(a.member));
    expect(made.status).toBe(201);
    const list = await json(made);
    expect(list.isApprover).toBe(false);
    const req = list.requirements[0];
    expect(req).toMatchObject({ status: 'new' });
    expect(req).not.toHaveProperty('organizationId');
    const noNote = await send('POST', `/api/admin/requirements/${req.id}/status`, { status: 'change_request' }, admin);
    expect(noNote.status).toBe(400);
    expect((await json(noNote)).error).toBe('impact_note_required');
    const cr = await send('POST', `/api/admin/requirements/${req.id}/status`, { status: 'change_request', impactNote: '4 extra hours, $600' }, admin);
    expect(cr.status).toBe(200);
    expect(await json(cr)).toMatchObject({ crLabel: 'CR-1', awaitingApprover: true });
    const denied = await send('POST', `/api/me/requirements/${req.id}/approve`, {}, as(a.member));
    expect(denied.status).toBe(403);
    expect((await json(denied)).error).toBe('not_approver');
    const ok = await send('POST', `/api/me/requirements/${req.id}/approve`, {}, as(a.approver));
    expect(ok.status).toBe(200);
    const view = await json(ok);
    expect(view.isApprover).toBe(true);
    expect(view.requirements[0]).toMatchObject({ awaitingApprover: false, impactNote: '4 extra hours, $600' });
    const lock = await send('POST', `/api/admin/requirements/${req.id}/status`, { status: 'small' }, admin);
    expect(lock.status).toBe(409);
  });

  it('comments from both sides appear in the thread', async () => {
    const a = await seed('harbor');
    const req = (await json(await send('POST', '/api/me/requirements', { body: 'Add a quiz' }, as(a.member)))).requirements[0];
    expect((await send('POST', `/api/me/requirements/${req.id}/comments`, { body: 'Can this be short?' }, as(a.member))).status).toBe(201);
    expect((await send('POST', `/api/admin/requirements/${req.id}/comments`, { body: 'Yes, five questions.' }, admin)).status).toBe(201);
    const mine = (await json(await ctx.call('/api/me/requirements', { headers: as(a.approver) }))).requirements[0];
    expect(mine.comments.map((c: any) => c.authorKind).sort()).toEqual(['client', 'owner']);
  });

  it('two clients: neither sees, comments on or approves the other\'s requirement', async () => {
    const a = await seed('harbor');
    const b = await seed('pine');
    const req = (await json(await send('POST', '/api/me/requirements', { body: 'Harbor secret' }, as(a.member)))).requirements[0];
    await send('POST', `/api/admin/requirements/${req.id}/status`, { status: 'change_request', impactNote: 'x' }, admin);
    expect((await json(await ctx.call('/api/me/requirements', { headers: as(b.member) }))).requirements).toEqual([]);
    expect((await send('POST', `/api/me/requirements/${req.id}/comments`, { body: 'hi' }, as(b.member))).status).toBe(404);
    expect((await send('POST', `/api/me/requirements/${req.id}/approve`, {}, as(b.approver))).status).toBe(404);
    const staff = await json(await ctx.call(`/api/admin/requirements?organizationId=${b.org}`, { headers: admin }));
    expect(staff.requirements).toEqual([]);
  });

  it('the assistant reads but cannot triage or comment; a client cannot reach staff routes; anonymous is refused', async () => {
    const a = await seed('harbor');
    const req = (await json(await send('POST', '/api/me/requirements', { body: 'Something' }, as(a.member)))).requirements[0];
    expect((await ctx.call('/api/admin/requirements', { headers: asst })).status).toBe(200);
    expect((await send('POST', `/api/admin/requirements/${req.id}/status`, { status: 'small' }, asst)).status).toBe(403);
    expect((await send('POST', `/api/admin/requirements/${req.id}/comments`, { body: 'no' }, asst)).status).toBe(403);
    expect((await ctx.call('/api/admin/requirements', { headers: as(a.member) })).status).toBeGreaterThanOrEqual(401);
    expect((await ctx.call('/api/me/requirements')).status).toBe(401);
    expect((await send('POST', '/api/me/requirements', { body: '   ' }, as(a.member))).status).toBe(400);
    expect((await send('POST', '/api/me/requirements', { body: 'x', links: ['http://insecure.example'] }, as(a.member))).status).toBe(400);
  });
});
