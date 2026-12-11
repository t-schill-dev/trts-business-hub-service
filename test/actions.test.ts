import { PGlite } from '@electric-sql/pglite';
import { beforeEach, describe, expect, it } from 'vitest';
import { setup, testEnv } from './helpers';
import { createApp } from '../src/app';
import { freshDatabase, PgDb } from './pgDb';

// Actions: what the owner asks a client to do. Real migrations on an in-memory Postgres.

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



const send = (orgId: string, body: Record<string, unknown>) => ctx.post(`/api/admin/clients/${orgId}/actions`, body, admin);

describe('actions', () => {
  it('the owner sends a documents action and an invoice action; the client sees both, the other client sees none', async () => {
    const { organizationId } = await addClient('Harbor Health', harbor);
    await addClient('Pine Camp', [{ displayName: 'Sam Ortiz', email: 'sam@pine.example' }]);
    const docs = await send(organizationId, { kind: 'documents', title: 'Send your course material', note: 'Slides and any handbook.' });
    expect(docs.status).toBe(201);
    expect((await send(organizationId, { kind: 'invoice', title: 'Pay the deposit invoice', linkUrl: 'https://invoice.example/1', dueOn: '2026-12-20' })).status).toBe(201);
    const mine = await json(await ctx.call('/api/me/actions', { headers: as('dana@harbor.example') }));
    expect(mine.actions.map((a: any) => a.title).sort()).toEqual(['Pay the deposit invoice', 'Send your course material']);
    expect(mine.actions.every((a: any) => a.status === 'open')).toBe(true);
    expect((await json(await ctx.call('/api/me/actions', { headers: as('sam@pine.example') }))).actions).toEqual([]);
    const staff = await json(await ctx.call(`/api/admin/clients/${organizationId}/actions`, { headers: admin }));
    expect(staff.actions).toHaveLength(2);
  });

  it('a client marks a documents action done but not an invoice; the owner closes the invoice', async () => {
    const { organizationId } = await addClient('Harbor Health', harbor);
    const docs = await json(await send(organizationId, { kind: 'documents', title: 'Send your course material' }));
    const inv = await json(await send(organizationId, { kind: 'invoice', title: 'Pay the deposit invoice', linkUrl: 'https://invoice.example/1' }));
    expect((await ctx.post(`/api/me/actions/${inv.id}/done`, {}, as('dana@harbor.example'))).status).toBe(404);
    expect((await ctx.post(`/api/me/actions/${docs.id}/done`, {}, as('lee@harbor.example'))).status).toBe(200);
    const list = await json(await ctx.call('/api/me/actions', { headers: as('dana@harbor.example') }));
    expect(list.actions.find((a: any) => a.id === docs.id)).toMatchObject({ status: 'done', closedBy: 'client' });
    expect((await ctx.post(`/api/admin/actions/${inv.id}/status`, { status: 'done' }, admin)).status).toBe(200);
    const after = await json(await ctx.call('/api/me/actions', { headers: as('dana@harbor.example') }));
    expect(after.actions.find((a: any) => a.id === inv.id)).toMatchObject({ status: 'done', closedBy: 'owner' });
  });

  it('another client cannot close it, a cancelled action is hidden from the client, and only https links are accepted', async () => {
    const { organizationId } = await addClient('Harbor Health', harbor);
    await addClient('Pine Camp', [{ displayName: 'Sam Ortiz', email: 'sam@pine.example' }]);
    const docs = await json(await send(organizationId, { kind: 'documents', title: 'Send your course material' }));
    expect((await ctx.post(`/api/me/actions/${docs.id}/done`, {}, as('sam@pine.example'))).status).toBe(404);
    expect((await send(organizationId, { kind: 'invoice', title: 'Bad link', linkUrl: 'http://invoice.example/1' })).status).toBe(400);
    await ctx.post(`/api/admin/actions/${docs.id}/status`, { status: 'cancelled' }, admin);
    expect((await json(await ctx.call('/api/me/actions', { headers: as('dana@harbor.example') }))).actions).toEqual([]);
    const staff = await json(await ctx.call(`/api/admin/clients/${organizationId}/actions`, { headers: admin }));
    expect(staff.actions[0].status).toBe('cancelled');
  });

  it('a client cannot send or change actions', async () => {
    const { organizationId } = await addClient('Harbor Health', harbor);
    const docs = await json(await send(organizationId, { kind: 'documents', title: 'Send your course material' }));
    expect((await ctx.post(`/api/admin/clients/${organizationId}/actions`, { kind: 'other', title: 'x' }, as('dana@harbor.example'))).status).toBeGreaterThanOrEqual(401);
    expect((await ctx.post(`/api/admin/actions/${docs.id}/status`, { status: 'done' }, as('dana@harbor.example'))).status).toBeGreaterThanOrEqual(401);
  });
});

describe('step actions', () => {
  it('a step is sent to the client as one action, closes when the step is done, and a client cannot close an agreement action', async () => {
    const { organizationId, stepId } = await addClient('Harbor Health', harbor);
    const first = await ctx.post(`/api/admin/steps/${stepId}/action`, {}, admin);
    expect(first.status).toBe(201);
    const a = await json(first);
    expect(a).toMatchObject({ kind: 'other', stepId, status: 'open', linkUrl: 'https://app.pandadoc.com/s/abc' });
    // sending again returns the same open action
    expect((await json(await ctx.post(`/api/admin/steps/${stepId}/action`, {}, admin))).id).toBe(a.id);
    expect((await json(await ctx.call(`/api/admin/clients/${organizationId}/actions`, { headers: admin }))).actions).toHaveLength(1);
    expect((await ctx.post(`/api/me/actions/${a.id}/done`, {}, as('dana@harbor.example'))).status).toBe(404);
    await ctx.send('PATCH', `/api/admin/steps/${stepId}`, { status: 'done' }, admin);
    const mine = await json(await ctx.call('/api/me/actions', { headers: as('dana@harbor.example') }));
    expect(mine.actions[0]).toMatchObject({ status: 'done', stepId });
  });

  it('a deposit invoice step can be sent without a link (the invoice is a file), other link steps cannot', async () => {
    const { stepId } = await addClient('Harbor Health', harbor);
    await pg.query(`update portal.steps set link = null where id = $1`, [stepId]);
    expect((await ctx.post(`/api/admin/steps/${stepId}/action`, {}, admin)).status).toBe(400);
    await pg.query(`update portal.steps set link_slot = 'deposit_invoice', signing_provider = null where id = $1`, [stepId]);
    const res = await ctx.post(`/api/admin/steps/${stepId}/action`, {}, admin);
    expect(res.status).toBe(201);
    expect(await json(res)).toMatchObject({ kind: 'invoice', stepId, linkUrl: null, status: 'open' });
  });

  it('an invoice file is attached to the action and shows by name until the file is removed', async () => {
    const { organizationId, stepId } = await addClient('Harbor Health', harbor);
    await pg.query(`update portal.steps set link = null, link_slot = 'deposit_invoice', signing_provider = null where id = $1`, [stepId]);
    const doc = await pg.query<{ id: string }>(
      `insert into portal.documents (organization_id, folder, purpose, display_name, r2_key, size_bytes, content_type, read_only, uploaded_by_admin, status)
       values ($1, 'from_owner', 'invoice', 'Invoice 1042.pdf', 'k1', 10, 'application/pdf', false, $2, 'ready') returning id`,
      [organizationId, ADMIN_ID],
    );
    const documentId = doc.rows[0]!.id;
    const res = await ctx.post(`/api/admin/steps/${stepId}/action`, { documentId }, admin);
    expect(res.status).toBe(201);
    expect(await json(res)).toMatchObject({ kind: 'invoice', documentId, fileName: 'Invoice 1042.pdf' });
    await pg.query(`update portal.documents set status = 'removed' where id = $1`, [documentId]);
    const list = await json(await ctx.call(`/api/admin/clients/${organizationId}/actions`, { headers: admin }));
    expect(list.actions[0]).toMatchObject({ documentId, fileName: null });
  });

  it('a client cannot send a step action', async () => {
    const { stepId } = await addClient('Harbor Health', harbor);
    expect((await ctx.post(`/api/admin/steps/${stepId}/action`, {}, as('dana@harbor.example'))).status).toBeGreaterThanOrEqual(401);
  });
});
