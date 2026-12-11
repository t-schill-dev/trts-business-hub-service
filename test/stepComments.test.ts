import { PGlite } from '@electric-sql/pglite';
import { beforeEach, describe, expect, it } from 'vitest';
import { setup } from './helpers';
import { freshDatabase, PgDb } from './pgDb';

// Comments on steps: one thread per step, off until the owner turns it on.
// Runs the real migrations (0008 included) on an in-memory Postgres.

const owner = 'owner@trts.example';
const ADMIN_ID = '00000000-0000-4000-8000-000000000001';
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
  await pg.query(`insert into portal.admins (id, email) values ($1, $2)`, [ADMIN_ID, owner]);
  ctx = setup({ db: new PgDb(pg) });
  ctx.directory.admins.push({ id: ADMIN_ID, authUserId: `user-${owner}`, email: owner });
  ctx.auth.verifiedFactors.set(`user-${owner}`, 'factor-1');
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
  return { organizationId: created.organizationId as string, stepId: agreement.id as string };
}

const clientList = async (email: string, stepId: string) =>
  json(await ctx.call(`/api/me/steps/${stepId}/comments`, { headers: as(email) }));
const ownerList = async (stepId: string) =>
  json(await ctx.call(`/api/admin/steps/${stepId}/comments`, { headers: admin }));

describe('comments on a step', () => {
  it('is off by default: the client sees no thread and cannot post', async () => {
    const { stepId } = await addClient('Harbor Health', harbor);
    expect(await clientList('dana@harbor.example', stepId)).toEqual({ enabled: false, comments: [] });
    const r = await ctx.post(`/api/me/steps/${stepId}/comments`, { body: 'Hello' }, as('dana@harbor.example'));
    expect(r.status).toBe(409);
    expect(await json(r)).toEqual({ error: 'comments_off' });
  });

  it('the owner turns the thread on; both sides post and read the same thread', async () => {
    const { stepId } = await addClient('Harbor Health', harbor);
    const on = await ctx.send('PUT', `/api/admin/steps/${stepId}/comments-on`, { enabled: true }, admin);
    expect(on.status).toBe(200);

    const fromClient = await ctx.post(`/api/me/steps/${stepId}/comments`, { body: '  Which handbook version?  ' }, as('dana@harbor.example'));
    expect(fromClient.status).toBe(201);
    const afterClient = await json(fromClient);
    expect(afterClient.enabled).toBe(true);
    expect(afterClient.comments).toEqual([
      expect.objectContaining({ authorKind: 'client', authorName: 'Dana Reyes', mine: true, body: 'Which handbook version?' }),
    ]);

    const reply = await ctx.post(`/api/admin/steps/${stepId}/comments`, { body: 'The 2026 one.' }, admin);
    expect(reply.status).toBe(201);

    const forOwner = await ownerList(stepId);
    expect(forOwner.comments.map((c: any) => [c.authorKind, c.mine])).toEqual([
      ['client', false],
      ['owner', true],
    ]);
    const forLee = await clientList('lee@harbor.example', stepId);
    expect(forLee.comments.map((c: any) => [c.authorKind, c.mine])).toEqual([
      ['client', false],
      ['owner', false],
    ]);
  });

  it('refuses an empty comment', async () => {
    const { stepId } = await addClient('Harbor Health', harbor);
    await ctx.send('PUT', `/api/admin/steps/${stepId}/comments-on`, { enabled: true }, admin);
    const r = await ctx.post(`/api/me/steps/${stepId}/comments`, { body: '   ' }, as('dana@harbor.example'));
    expect(r.status).toBe(400);
  });

  it('turning the thread off hides it from the client, but the owner keeps it', async () => {
    const { stepId } = await addClient('Harbor Health', harbor);
    await ctx.send('PUT', `/api/admin/steps/${stepId}/comments-on`, { enabled: true }, admin);
    await ctx.post(`/api/me/steps/${stepId}/comments`, { body: 'Question' }, as('dana@harbor.example'));
    await ctx.send('PUT', `/api/admin/steps/${stepId}/comments-on`, { enabled: false }, admin);

    expect(await clientList('dana@harbor.example', stepId)).toEqual({ enabled: false, comments: [] });
    const forOwner = await ownerList(stepId);
    expect(forOwner.enabled).toBe(false);
    expect(forOwner.comments).toHaveLength(1);
  });

  it('a client of another organization cannot read or post to this thread', async () => {
    const { stepId } = await addClient('Harbor Health', harbor);
    await addClient('Second Co', [{ displayName: 'Kim Ng', email: 'kim@second.example' }]);
    await ctx.send('PUT', `/api/admin/steps/${stepId}/comments-on`, { enabled: true }, admin);
    const read = await ctx.call(`/api/me/steps/${stepId}/comments`, { headers: as('kim@second.example') });
    expect(read.status).toBe(404);
    const write = await ctx.post(`/api/me/steps/${stepId}/comments`, { body: 'Hi' }, as('kim@second.example'));
    expect(write.status).toBe(404);
  });

  it('the owner routes need the authenticator code', async () => {
    const { stepId } = await addClient('Harbor Health', harbor);
    const aal1 = { Cookie: `trts_session=tok:user-${owner}:aal1` };
    expect((await ctx.call(`/api/admin/steps/${stepId}/comments`, { headers: aal1 })).status).toBe(403);
  });

  it('comments cannot be edited or deleted', async () => {
    const { stepId } = await addClient('Harbor Health', harbor);
    await ctx.send('PUT', `/api/admin/steps/${stepId}/comments-on`, { enabled: true }, admin);
    await ctx.post(`/api/me/steps/${stepId}/comments`, { body: 'Original' }, as('dana@harbor.example'));
    await expect(pg.query(`update portal.step_comments set body = 'changed'`)).rejects.toThrow();
    await expect(pg.query(`delete from portal.step_comments`)).rejects.toThrow();
  });
});
