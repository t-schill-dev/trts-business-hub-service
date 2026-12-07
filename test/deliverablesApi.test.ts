import { PGlite } from '@electric-sql/pglite';
import { beforeEach, describe, expect, it } from 'vitest';
import { setup, testEnv, type FakeMailer } from './helpers';
import { createApp } from '../src/app';
import { freshDatabase, PgDb } from './pgDb';

// Deliverables API (Phase 5a): owner manages, assistant reads, clients see only their own. Real migrations on an in-memory Postgres.

const owner = 'owner@trts.example';
const ADMIN_ID = '00000000-0000-4000-8000-000000000001';
const ASSISTANT_ID = '00000000-0000-4000-8000-000000000002';
const assistant = 'assistant@trts.example';
const asst = { Cookie: `trts_session=tok:user-${assistant}:aal2` };
const admin = { Cookie: `trts_session=tok:user-${owner}:aal2` };
const as = (email: string) => ({ Cookie: `trts_session=tok:user-${email}:aal1` });
const harbor = [
  { displayName: 'Dana Reyes', email: 'dana@harbor.example' },
  { displayName: 'Lee Park', email: 'lee@harbor.example' },
];

let pg: PGlite;
let ctx: ReturnType<typeof setup>;

beforeEach(async () => {
  pg = await freshDatabase();
  await pg.query(`insert into portal.admins (id, email, role) values ($1, $2, 'owner'), ($3, $4, 'assistant')`, [ADMIN_ID, owner, ASSISTANT_ID, assistant]);
  ctx = setup({ db: new PgDb(pg) });
  ctx.directory.admins.push({ id: ADMIN_ID, authUserId: `user-${owner}`, email: owner, role: 'owner' }, { id: ASSISTANT_ID, authUserId: `user-${assistant}`, email: assistant, role: 'assistant' });
  ctx.auth.verifiedFactors.set(`user-${owner}`, 'factor-1');
  ctx.auth.verifiedFactors.set(`user-${assistant}`, 'factor-2');
});

const json = async (res: Response) => (await res.json()) as any;

async function addClient(name: string, contacts: { displayName: string; email: string }[]) {
  const steps = (await json(await ctx.call('/api/admin/templates/default', { headers: admin }))).items.filter((i: any) => !i.startsOff);
  const res = await ctx.post(
    '/api/admin/clients',
    {
      organization: { name, peopleLimit: 3 },
      project: { name: `${name} course` },
      contacts,
      approverIndex: 0,
      links: {
        agreement: 'https://app.pandadoc.com/s/abc',
        deposit_invoice: 'https://invoice.example/123',
        kickoff: 'https://cal.example/kickoff',
      },
      steps,
      send: true,
    },
    admin,
  );
  expect(res.status).toBe(201);
  const created = await json(res);
  const page = await json(await ctx.call(`/api/admin/clients/${created.organizationId}`, { headers: admin }));
  for (const p of page.people) {
    ctx.directory.people.push({
      id: p.id,
      organizationId: created.organizationId,
      authUserId: `user-${p.email}`,
      email: p.email,
      displayName: p.displayName,
    });
  }
  const agreement = page.projects[0].steps.find((s: any) => s.linkSlot === 'agreement');
  return { organizationId: created.organizationId as string, projectId: page.projects[0].id as string };
}




/** Skip every onboarding step, then move the project to the Project phase through the API. */
async function startProject(projectId: string) {
  await pg.query(`update portal.steps set status = 'skipped' where project_id = $1`, [projectId]);
  expect((await ctx.post(`/api/admin/projects/${projectId}/phase`, { to: 'project' }, admin)).status).toBe(200);
}
const list = async (projectId: string, who = admin) => json(await ctx.call(`/api/admin/projects/${projectId}/deliverables`, { headers: who }));

describe('deliverables API', () => {
  it('the design document appears when the project starts; the owner adds, edits, moves and removes modules', async () => {
    const { projectId } = await addClient('Harbor Health', harbor);
    await startProject(projectId);
    expect((await list(projectId)).deliverables.map((d: any) => d.title)).toEqual(['Design document']);
    const a = await ctx.post(`/api/admin/projects/${projectId}/deliverables`, { title: 'Module 1' }, admin);
    expect(a.status).toBe(201);
    await ctx.post(`/api/admin/projects/${projectId}/deliverables`, { title: 'Module 2', isFinal: true, reviewDays: 7 }, admin);
    let l = (await list(projectId)).deliverables;
    expect(l.map((d: any) => [d.title, d.state])).toEqual([['Design document', 'waiting_owner'], ['Module 1', 'locked'], ['Module 2', 'locked']]);
    expect(l[2]).toMatchObject({ isFinal: true, reviewDays: 7 });
    expect((await ctx.post(`/api/admin/projects/${projectId}/deliverables`, { title: 'Second final', isFinal: true }, admin)).status).toBe(409);
    const renamed = await json(await ctx.call(`/api/admin/deliverables/${l[1].id}`, { method: 'PATCH', headers: { ...admin, 'Content-Type': 'application/json' }, body: JSON.stringify({ title: 'Course build' }) }));
    expect(renamed.deliverables[1].title).toBe('Course build');
    const moved = await json(await ctx.post(`/api/admin/deliverables/${l[2].id}/move`, { direction: 'up' }, admin));
    expect(moved.deliverables.map((d: any) => d.title)).toEqual(['Design document', 'Module 2', 'Course build']);
    expect((await ctx.post(`/api/admin/deliverables/${l[2].id}/move`, { direction: 'up' }, admin)).status).toBe(400); // would pass the design document
    const del = (id: string, who = admin) => ctx.call(`/api/admin/deliverables/${id}`, { method: 'DELETE', headers: { ...who, 'Content-Type': 'application/json' } });
    expect((await del(l[0].id)).status).toBe(400);
    expect((await del(l[1].id)).status).toBe(200);
    l = (await list(projectId)).deliverables;
    expect(l).toHaveLength(2);
  });

  it('nothing can be added during onboarding, and a bad body is refused', async () => {
    const { projectId } = await addClient('Harbor Health', harbor);
    expect((await ctx.post(`/api/admin/projects/${projectId}/deliverables`, { title: 'Too early' }, admin)).status).toBe(409);
    await startProject(projectId);
    expect((await ctx.post(`/api/admin/projects/${projectId}/deliverables`, { title: '   ' }, admin)).status).toBe(400);
    expect((await ctx.post(`/api/admin/projects/${projectId}/deliverables`, { title: 'x', reviewDays: 99 }, admin)).status).toBe(400);
    expect((await ctx.post(`/api/admin/projects/${projectId}/deliverables`, { title: 'x', extra: 1 } as any, admin)).status).toBeLessThan(500);
  });

  it('the assistant can read the list but change nothing', async () => {
    const { projectId } = await addClient('Harbor Health', harbor);
    await startProject(projectId);
    const l = (await list(projectId, asst)).deliverables;
    expect(l).toHaveLength(1);
    expect((await ctx.post(`/api/admin/projects/${projectId}/deliverables`, { title: 'No' }, asst)).status).toBe(403);
    expect((await ctx.post(`/api/admin/deliverables/${l[0].id}/move`, { direction: 'down' }, asst)).status).toBe(403);
    expect((await ctx.call(`/api/admin/deliverables/${l[0].id}`, { method: 'PATCH', headers: { ...asst, 'Content-Type': 'application/json' }, body: JSON.stringify({ title: 'No' }) })).status).toBe(403);
    expect((await ctx.call(`/api/admin/deliverables/${l[0].id}`, { method: 'DELETE', headers: { ...asst, 'Content-Type': 'application/json' } })).status).toBe(403);
  });

  it('a client sees only their own project, nothing in onboarding, and cannot change anything', async () => {
    const harborClient = await addClient('Harbor Health', harbor);
    const pine = await addClient('Pine Camp', [{ displayName: 'Sam Ortiz', email: 'sam@pine.example' }]);
    const mine = () => ctx.call('/api/me/deliverables', { headers: as('dana@harbor.example') });
    expect(await json(await mine())).toMatchObject({ phase: 'onboarding', deliverables: [] });
    await startProject(harborClient.projectId);
    await startProject(pine.projectId);
    await ctx.post(`/api/admin/projects/${pine.projectId}/deliverables`, { title: 'Pine only' }, admin);
    const seen = await json(await mine());
    expect(seen).toMatchObject({ phase: 'project', projectName: 'Harbor Health course' });
    expect(seen.deliverables.map((d: any) => d.title)).toEqual(['Design document']);
    expect((await json(await ctx.call('/api/me/deliverables', { headers: as('sam@pine.example') }))).deliverables).toHaveLength(2);
    // a client cannot read another project's list through the staff route, or write
    expect((await ctx.call(`/api/admin/projects/${pine.projectId}/deliverables`, { headers: as('dana@harbor.example') })).status).toBe(403);
    expect((await ctx.post(`/api/admin/projects/${harborClient.projectId}/deliverables`, { title: 'No' }, as('dana@harbor.example'))).status).toBe(403);
    // staff are not clients
    expect((await ctx.call('/api/me/deliverables', { headers: admin })).status).toBe(403);
  });

  const readyFile = async (organizationId: string, name = 'Design document v1.pdf') =>
    (await pg.query<{ id: string }>(
      `insert into portal.documents (organization_id, folder, display_name, r2_key, size_bytes, content_type, status, uploaded_by_admin, ready_at)
       values ($1, 'from_owner', $2, $3, 1000, 'application/pdf', 'ready', $4, now()) returning id`,
      [organizationId, name, `key-${Math.random()}`, ADMIN_ID],
    )).rows[0]!.id;

  it('the owner posts a round; the client sees it and its first look is recorded; the assistant cannot post', async () => {
    const h = await addClient('Harbor Health', harbor);
    const pine = await addClient('Pine Camp', [{ displayName: 'Sam Ortiz', email: 'sam@pine.example' }]);
    await startProject(h.projectId);
    const design = (await list(h.projectId)).deliverables[0];
    const doc = await readyFile(h.organizationId);
    expect((await ctx.post(`/api/admin/deliverables/${design.id}/rounds`, { documentId: doc }, asst)).status).toBe(403);
    const posted = await ctx.post(`/api/admin/deliverables/${design.id}/rounds`, { documentId: doc, note: 'Start with the audience section.' }, admin);
    expect(posted.status).toBe(201);
    const after = (await json(posted)).deliverables[0];
    expect(after).toMatchObject({ state: 'in_review', includedRounds: 2 });
    expect(after.rounds[0]).toMatchObject({ roundNo: 1, extra: false, note: 'Start with the audience section.', document: { id: doc, name: 'Design document v1.pdf', available: true } });
    // it is the client's turn: a second post is refused
    expect((await ctx.post(`/api/admin/deliverables/${design.id}/rounds`, { documentId: await readyFile(h.organizationId) }, admin)).status).toBe(409);
    // the client sees it, and noting a first look works once per person
    const mine = await json(await ctx.call('/api/me/deliverables', { headers: as('dana@harbor.example') }));
    const roundId = mine.deliverables[0].rounds[0].id;
    expect((await ctx.post(`/api/me/rounds/${roundId}/viewed`, {}, as('dana@harbor.example'))).status).toBe(200);
    expect((await ctx.post(`/api/me/rounds/${roundId}/viewed`, {}, as('dana@harbor.example'))).status).toBe(200);
    expect((await pg.query(`select 1 from portal.round_views where round_id = $1`, [roundId])).rows).toHaveLength(1);
    expect((await list(h.projectId)).deliverables[0].rounds[0].firstViewedAt).toEqual(expect.any(String));
    // another client cannot see or mark it
    expect((await ctx.post(`/api/me/rounds/${roundId}/viewed`, {}, as('sam@pine.example'))).status).toBe(404);
    void pine;
    // staff are not clients
    expect((await ctx.post(`/api/me/rounds/${roundId}/viewed`, {}, admin)).status).toBe(403);
  });

  it('a round needs exactly one source; a link only on the final delivery; https only; another client\'s file is refused', async () => {
    const h = await addClient('Harbor Health', harbor);
    const pine = await addClient('Pine Camp', [{ displayName: 'Sam Ortiz', email: 'sam@pine.example' }]);
    await startProject(h.projectId);
    const design = (await list(h.projectId)).deliverables[0];
    const post = (body: Record<string, unknown>) => ctx.post(`/api/admin/deliverables/${design.id}/rounds`, body, admin);
    expect((await post({})).status).toBe(400);
    expect((await post({ documentId: await readyFile(h.organizationId), linkUrl: 'https://lms.example/c' })).status).toBe(400);
    expect((await post({ linkUrl: 'http://lms.example/c' })).status).toBe(400);
    expect((await post({ linkUrl: 'https://lms.example/c' })).status).toBe(400); // not the final delivery
    expect((await post({ documentId: await readyFile(pine.organizationId) })).status).toBe(404);
    expect((await post({ documentId: 'not-a-uuid' })).status).toBe(400);
  });

  it('a file used by a round cannot be removed, and the deliverable cannot be removed once it has a round', async () => {
    const h = await addClient('Harbor Health', harbor);
    await startProject(h.projectId);
    const design = (await list(h.projectId)).deliverables[0];
    const mod = (await json(await ctx.post(`/api/admin/projects/${h.projectId}/deliverables`, { title: 'Module 1' }, admin))).deliverables[1];
    const doc = await readyFile(h.organizationId);
    await ctx.post(`/api/admin/deliverables/${design.id}/rounds`, { documentId: doc }, admin);
    const rm = await ctx.call(`/api/admin/files/${doc}`, { method: 'DELETE', headers: { ...admin, 'Content-Type': 'application/json' } });
    expect(rm.status).toBe(409);
    // a module with no round can still be removed
    expect((await ctx.call(`/api/admin/deliverables/${mod.id}`, { method: 'DELETE', headers: { ...admin, 'Content-Type': 'application/json' } })).status).toBe(200);
  });

  it('the approver decides over the API; changes need a comment; the owner is told once; the team can comment', async () => {
    const h = await addClient('Harbor Health', harbor);
    await startProject(h.projectId);
    const design = (await list(h.projectId)).deliverables[0];
    await ctx.post(`/api/admin/deliverables/${design.id}/rounds`, { documentId: await readyFile(h.organizationId) }, admin);
    const roundId = (await json(await ctx.call('/api/me/deliverables', { headers: as('dana@harbor.example') }))).deliverables[0].rounds[0].id;
    const dana = as('dana@harbor.example');
    const lee = as('lee@harbor.example');
    // the rest of the team reads and comments but cannot decide
    expect((await json(await ctx.call('/api/me/deliverables', { headers: lee }))).isApprover).toBe(false);
    expect((await ctx.post(`/api/me/rounds/${roundId}/decision`, { outcome: 'approved' }, lee)).status).toBe(403);
    expect((await ctx.post(`/api/me/rounds/${roundId}/comments`, { body: 'Is the survey data in here?' }, lee)).status).toBe(201);
    expect((await ctx.post(`/api/admin/rounds/${roundId}/comments`, { body: 'Yes, page 4.' }, asst)).status).toBe(403);
    expect((await ctx.post(`/api/admin/rounds/${roundId}/comments`, { body: 'Yes, page 4.' }, admin)).status).toBe(201);
    // changes need a comment
    expect((await ctx.post(`/api/me/rounds/${roundId}/decision`, { outcome: 'changes_requested' }, dana)).status).toBe(400);
    const res = await ctx.post(`/api/me/rounds/${roundId}/decision`, { outcome: 'changes_requested', comment: 'Add the nurse managers.' }, dana);
    expect(res.status).toBe(200);
    const after = await json(res);
    expect(after.event).toBeUndefined();
    expect(after.isApprover).toBe(true);
    expect(after.deliverables[0]).toMatchObject({ state: 'waiting_owner' });
    // the test clock is frozen, so the three comments share a timestamp: compare as a set
    expect(after.deliverables[0].rounds[0].comments.map((c: any) => c.body).sort()).toEqual(['Add the nurse managers.', 'Is the survey data in here?', 'Yes, page 4.']);
    // a second decision on the closed round is refused; so is commenting on it
    expect((await ctx.post(`/api/me/rounds/${roundId}/decision`, { outcome: 'approved' }, dana)).status).toBe(409);
    expect((await ctx.post(`/api/me/rounds/${roundId}/comments`, { body: 'late' }, lee)).status).toBe(409);
    // the owner got one email: who and what, never the comment
    const alerts = (ctx.deps.mailer as FakeMailer).decisionAlerts;
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({ to: owner, outcome: 'changes_requested', organization: 'Harbor Health', title: 'Design document', round: 1 });
    expect(JSON.stringify(alerts)).not.toContain('nurse managers');
    // another client cannot read or decide
    const pine = await addClient('Pine Camp', [{ displayName: 'Sam Ortiz', email: 'sam@pine.example' }]);
    void pine;
    expect((await ctx.post(`/api/me/rounds/${roundId}/decision`, { outcome: 'approved' }, as('sam@pine.example'))).status).toBe(404);
    expect((await ctx.post(`/api/me/rounds/${roundId}/comments`, { body: 'hi' }, as('sam@pine.example'))).status).toBe(404);
  });

  it('approval over the API opens the next deliverable', async () => {
    const h = await addClient('Harbor Health', harbor);
    await startProject(h.projectId);
    await ctx.post(`/api/admin/projects/${h.projectId}/deliverables`, { title: 'Module 1' }, admin);
    const design = (await list(h.projectId)).deliverables[0];
    await ctx.post(`/api/admin/deliverables/${design.id}/rounds`, { documentId: await readyFile(h.organizationId) }, admin);
    const dana = as('dana@harbor.example');
    const roundId = (await json(await ctx.call('/api/me/deliverables', { headers: dana }))).deliverables[0].rounds[0].id;
    const after = await json(await ctx.post(`/api/me/rounds/${roundId}/decision`, { outcome: 'approved' }, dana));
    expect(after.deliverables.map((d: any) => d.state)).toEqual(['approved', 'waiting_owner']);
    expect((ctx.deps.mailer as FakeMailer).decisionAlerts[0]).toMatchObject({ outcome: 'approved' });
  });

  it('the project conversation: the client team, the owner and the assistant write, another client sees nothing', async () => {
    const h = await addClient('Harbor Health', harbor);
    const pine = await addClient('Pine Camp', [{ displayName: 'Sam Ortiz', email: 'sam@pine.example' }]);
    const dana = as('dana@harbor.example');
    expect((await ctx.post('/api/me/project-comments', { body: '  ' }, dana)).status).toBe(400);
    expect((await ctx.post('/api/me/project-comments', { body: 'When is the kickoff?' }, dana)).status).toBe(201);
    const r = await ctx.post(`/api/admin/projects/${h.projectId}/comments`, { body: 'Tuesday at 10.' }, admin);
    expect(r.status).toBe(201);
    // the test clock is frozen, so both messages share a timestamp: compare as a set
    expect((await json(r)).comments.map((c: any) => c.body).sort()).toEqual(['Tuesday at 10.', 'When is the kickoff?']);
    // the assistant may reply too
    expect((await ctx.post(`/api/admin/projects/${h.projectId}/comments`, { body: 'Bring the logo files.' }, asst)).status).toBe(201);
    expect((await json(await ctx.call(`/api/admin/projects/${h.projectId}/comments`, { headers: asst }))).comments).toHaveLength(3);
    expect((await json(await ctx.call('/api/me/project-comments', { headers: as('lee@harbor.example') }))).comments).toHaveLength(3);
    expect((await json(await ctx.call('/api/me/project-comments', { headers: as('sam@pine.example') }))).comments).toEqual([]);
    expect((await ctx.call('/api/me/project-comments', { headers: admin })).status).toBe(403);
    void pine;
  });

  it('the client inbox: client writing in every place shows up, unread is per staff member, and either can reply', async () => {
    const h = await addClient('Harbor Health', harbor);
    const pine = await addClient('Pine Camp', [{ displayName: 'Sam Ortiz', email: 'sam@pine.example' }]);
    void pine;
    const dana = as('dana@harbor.example');
    expect((await json(await ctx.call('/api/admin/client-inbox', { headers: admin }))).clients).toEqual([]);
    await ctx.post('/api/me/project-comments', { body: 'When is the kickoff?' }, dana);
    const inbox = await json(await ctx.call('/api/admin/client-inbox', { headers: admin }));
    expect(inbox.unreadTotal).toBe(1);
    expect(inbox.clients).toHaveLength(1);
    expect(inbox.clients[0]).toMatchObject({ organizationId: h.organizationId, name: 'Harbor Health', unread: 1, projectId: h.projectId });
    expect(inbox.clients[0].last).toMatchObject({ area: 'message', body: 'When is the kickoff?', authorName: 'Dana Reyes' });
    // the thread, then marking it read is each person's own
    const thread = await json(await ctx.call(`/api/admin/client-inbox/${h.organizationId}`, { headers: asst }));
    expect(thread.comments.map((c: any) => [c.area, c.fromClient])).toEqual([['message', true]]);
    expect((await ctx.post(`/api/admin/client-inbox/${h.organizationId}/seen`, {}, admin)).status).toBe(200);
    expect((await json(await ctx.call('/api/admin/client-inbox', { headers: admin }))).unreadTotal).toBe(0);
    expect((await json(await ctx.call('/api/admin/client-inbox', { headers: asst }))).unreadTotal).toBe(1);
    // the assistant replies; clients cannot reach the inbox; unknown client is 404
    expect((await ctx.post(`/api/admin/projects/${h.projectId}/comments`, { body: 'Soon.' }, asst)).status).toBe(201);
    expect((await ctx.call('/api/admin/client-inbox', { headers: dana })).status).toBeGreaterThanOrEqual(401);
    expect((await ctx.call('/api/admin/client-inbox/00000000-0000-4000-8000-0000000000aa', { headers: admin })).status).toBe(404);
  });

  it('client notifications: a running list per staff member, mark read or unread, delete from my own list', async () => {
    const h = await addClient('Harbor Health', harbor);
    const dana = as('dana@harbor.example');
    await ctx.post('/api/me/project-comments', { body: 'When is the kickoff?' }, dana);
    await ctx.post('/api/me/project-comments', { body: 'Can we move it?' }, dana);
    const list = async (who: any) => json(await ctx.call('/api/admin/client-notifications', { headers: who }));
    const a = await list(admin);
    expect(a.unread).toBe(2);
    expect(a.items[0]).toMatchObject({ organizationId: h.organizationId, organizationName: 'Harbor Health', area: 'message', authorName: 'Dana Reyes', read: false, link: `/admin/contacts/${h.organizationId}/portal` });
    const ids = a.items.map((i: any) => i.id);
    // mark one read, then unread again, then all read
    expect((await ctx.post('/api/admin/client-notifications/read', { ids: [ids[0]], read: true }, admin)).status).toBe(200);
    expect((await list(admin)).unread).toBe(1);
    await ctx.post('/api/admin/client-notifications/read', { ids: [ids[0]], read: false }, admin);
    expect((await list(admin)).unread).toBe(2);
    await ctx.post('/api/admin/client-notifications/read', { ids: [], read: true }, admin);
    expect((await list(admin)).unread).toBe(0);
    // the assistant has her own copy
    expect((await list(asst)).unread).toBe(2);
    // delete needs ids, and only changes my own list
    expect((await ctx.post('/api/admin/client-notifications/delete', { ids: [] }, admin)).status).toBe(400);
    expect((await ctx.post('/api/admin/client-notifications/delete', { ids: [ids[0]] }, admin)).status).toBe(200);
    expect((await list(admin)).items).toHaveLength(1);
    expect((await list(asst)).items).toHaveLength(2);
    // a deleted item stays deleted when everything is marked unread again
    await ctx.post('/api/admin/client-notifications/read', { ids: [], read: false }, admin);
    expect((await list(admin)).items).toHaveLength(1);
    // the comment itself is untouched, and clients cannot reach the list
    expect((await json(await ctx.call('/api/me/project-comments', { headers: dana }))).comments).toHaveLength(2);
    expect((await ctx.call('/api/admin/client-notifications', { headers: dana })).status).toBeGreaterThanOrEqual(401);
  });
});
