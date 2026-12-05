import { PGlite } from '@electric-sql/pglite';
import { beforeEach, describe, expect, it } from 'vitest';
import { setup } from './helpers';
import { freshDatabase, PgDb } from './pgDb';

// Invoices API (Phase 6a): owner writes, assistant reads, a client reads only their own sent and paid ones.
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

async function seed(name: string, email: string) {
  const o = (await pg.query<{ id: string }>(`insert into portal.organizations (name, people_limit) values ($1, 3) returning id`, [name])).rows[0]!.id;
  const person = (await pg.query<{ id: string }>(`insert into portal.people (organization_id, email, display_name) values ($1, $2, $3) returning id`, [o, email, name])).rows[0]!.id;
  const project = (await pg.query<{ id: string }>(`insert into portal.projects (organization_id, name) values ($1, $2) returning id`, [o, `${name} course`])).rows[0]!.id;
  ctx.directory.people.push({ id: person, organizationId: o, authUserId: `user-${email}`, email, displayName: name });
  return { org: o, project };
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

describe('invoices API', () => {
  it('the owner adds, sends and marks paid in Canadian dollars; the client sees it after it is sent', async () => {
    const a = await seed('Harbor', 'dana@harbor.example');
    const made = await send('POST', `/api/admin/projects/${a.project}/invoices`, { label: 'Module 1', amountCents: 250000, currency: 'CAD', link: 'https://pay.example/1' }, admin);
    expect(made.status).toBe(201);
    const inv = await json(made);
    expect(inv).toMatchObject({ status: 'draft', currency: 'CAD', amountCents: 250000 });
    expect((await json(await ctx.call('/api/me/invoices', { headers: as('dana@harbor.example') }))).invoices).toEqual([]);
    expect((await send('POST', `/api/admin/invoices/${inv.id}/status`, { status: 'sent' }, admin)).status).toBe(200);
    const mine = (await json(await ctx.call('/api/me/invoices', { headers: as('dana@harbor.example') }))).invoices;
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ label: 'Module 1', currency: 'CAD', status: 'sent' });
    expect(mine[0]).not.toHaveProperty('followUpOn');
    expect((await send('POST', `/api/admin/invoices/${inv.id}/status`, { status: 'paid' }, admin)).status).toBe(200);
    const list = await json(await ctx.call(`/api/admin/invoices?organizationId=${a.org}`, { headers: admin }));
    expect(list.invoices[0]).toMatchObject({ status: 'paid', organizationName: 'Harbor' });
  });

  it('refuses bad input and locked changes with clear codes', async () => {
    const a = await seed('Harbor', 'dana@harbor.example');
    const post = (data: unknown) => send('POST', `/api/admin/projects/${a.project}/invoices`, data, admin);
    expect((await post({ label: 'x', amountCents: 100, currency: 'EUR' })).status).toBe(400);
    expect((await post({ label: 'x', amountCents: 0 })).status).toBe(400);
    expect((await post({ label: 'x', amountCents: 100, link: 'http://insecure.example' })).status).toBe(400);
    const inv = await json(await post({ label: 'Deposit', amountCents: 100 }));
    const noLink = await send('POST', `/api/admin/invoices/${inv.id}/status`, { status: 'sent' }, admin);
    expect(noLink.status).toBe(400);
    expect((await json(noLink)).error).toBe('invoice_needs_link');
    await send('PATCH', `/api/admin/invoices/${inv.id}`, { label: 'Deposit', amountCents: 100, link: 'https://pay.example/2' }, admin);
    await send('POST', `/api/admin/invoices/${inv.id}/status`, { status: 'sent' }, admin);
    const change = await send('PATCH', `/api/admin/invoices/${inv.id}`, { label: 'Deposit', amountCents: 200, link: 'https://pay.example/2' }, admin);
    expect(change.status).toBe(409);
    expect((await send('DELETE', `/api/admin/invoices/${inv.id}`, {}, admin)).status).toBe(409);
  });

  it('the assistant reads the list but changes nothing; a client cannot reach the staff routes', async () => {
    const a = await seed('Harbor', 'dana@harbor.example');
    const inv = await json(await send('POST', `/api/admin/projects/${a.project}/invoices`, { label: 'Deposit', amountCents: 100 }, admin));
    expect((await ctx.call('/api/admin/invoices', { headers: asst })).status).toBe(200);
    expect((await send('POST', `/api/admin/projects/${a.project}/invoices`, { label: 'No', amountCents: 100 }, asst)).status).toBe(403);
    expect((await send('PATCH', `/api/admin/invoices/${inv.id}`, { label: 'No', amountCents: 100 }, asst)).status).toBe(403);
    expect((await send('POST', `/api/admin/invoices/${inv.id}/status`, { status: 'sent' }, asst)).status).toBe(403);
    expect((await send('DELETE', `/api/admin/invoices/${inv.id}`, {}, asst)).status).toBe(403);
    expect((await ctx.call('/api/admin/invoices', { headers: as('dana@harbor.example') })).status).toBeGreaterThanOrEqual(401);
    expect((await ctx.call('/api/me/invoices')).status).toBe(401);
  });

  it('one client never sees another client\'s invoice', async () => {
    const a = await seed('Harbor', 'dana@harbor.example');
    const b = await seed('Pine', 'sam@pine.example');
    const inv = await json(await send('POST', `/api/admin/projects/${b.project}/invoices`, { label: 'Pine only', amountCents: 100, link: 'https://pay.example/9' }, admin));
    await send('POST', `/api/admin/invoices/${inv.id}/status`, { status: 'sent' }, admin);
    expect((await json(await ctx.call('/api/me/invoices', { headers: as('dana@harbor.example') }))).invoices).toEqual([]);
    expect(a.org).not.toBe(b.org);
  });
});
