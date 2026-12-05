import { PGlite } from '@electric-sql/pglite';
import { beforeEach, describe, expect, it } from 'vitest';
import { setup, testEnv } from './helpers';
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
  const steps = (await json(await ctx.call('/api/admin/templates/default', { headers: admin }))).items;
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
});
