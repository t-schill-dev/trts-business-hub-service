import { PGlite } from '@electric-sql/pglite';
import { beforeEach, describe, expect, it } from 'vitest';
import { DbError } from '../src/lib/db';
import { freshDatabase, PgDb } from './pgDb';

// Invoices (migration 0052), on the real migrations in an in-memory Postgres.
const ADMIN = '00000000-0000-4000-8000-000000000001';
let pg: PGlite;
let db: PgDb;

async function org(name: string, email: string) {
  const o = (await pg.query<{ id: string }>(`insert into portal.organizations (name, people_limit) values ($1, 3) returning id`, [name])).rows[0]!.id;
  const person = (await pg.query<{ id: string }>(`insert into portal.people (organization_id, email, display_name) values ($1, $2, $3) returning id`, [o, email, `${name} person`])).rows[0]!.id;
  const project = (await pg.query<{ id: string }>(`insert into portal.projects (organization_id, name) values ($1, $2) returning id`, [o, `${name} course`])).rows[0]!.id;
  return { org: o, person, project };
}
async function invoiceFile(orgId: string, name = 'deposit.pdf') {
  return (await pg.query<{ id: string }>(
    `insert into portal.documents (organization_id, folder, display_name, r2_key, size_bytes, content_type, status, purpose, uploaded_by_admin)
     values ($1, 'from_owner', $2, gen_random_uuid()::text, 100, 'application/pdf', 'ready', 'invoice', $3) returning id`, [orgId, name, ADMIN])).rows[0]!.id;
}
const refused = async (p: Promise<unknown>, reason: string) => {
  const e = await p.then(() => null, (x) => x);
  expect(e).toBeInstanceOf(DbError);
  expect((e as DbError).reason).toBe(reason);
};
const add = (a: { project: string }, extra: Record<string, unknown> = {}) =>
  db.rpc<any>('admin_add_invoice', { adminId: ADMIN, projectId: a.project, label: 'Deposit (25%)', amountCents: 125000, link: 'https://pay.example/inv/1', now: '2026-12-08T15:00:00Z', ...extra });

beforeEach(async () => {
  pg = await freshDatabase();
  db = new PgDb(pg);
  await pg.query(`insert into portal.admins (id, email, role) values ($1, 'owner@trts.example', 'owner')`, [ADMIN]);
});

describe('invoices', () => {
  it('walks draft, sent, paid, with the dates the owner sees', async () => {
    const a = await org('Harbor', 'dana@harbor.example');
    const inv = await add(a, { followUpOn: '2026-12-15' });
    expect(inv).toMatchObject({ status: 'draft', currency: 'USD', amountCents: 125000, sentOn: null, overdue: false });
    const sent = await db.rpc<any>('admin_set_invoice_status', { adminId: ADMIN, invoiceId: inv.id, status: 'sent', now: '2026-12-08T15:00:00Z' });
    expect(sent).toMatchObject({ status: 'sent', sentOn: '2026-12-08', paidOn: null });
    const paid = await db.rpc<any>('admin_set_invoice_status', { adminId: ADMIN, invoiceId: inv.id, status: 'paid', now: '2026-12-10T15:00:00Z' });
    expect(paid).toMatchObject({ status: 'paid', paidOn: '2026-12-10', sentOn: '2026-12-08' });
    const back = await db.rpc<any>('admin_set_invoice_status', { adminId: ADMIN, invoiceId: inv.id, status: 'sent', now: '2026-12-11T15:00:00Z' });
    expect(back).toMatchObject({ status: 'sent', paidOn: null, sentOn: '2026-12-08' });
    const events = (await pg.query<{ event: string }>(`select event from portal.activity_log where organization_id = $1`, [a.org])).rows.map((r) => r.event);
    expect(events.filter((e) => e === 'invoice_status')).toHaveLength(3);
    expect(events).toContain('invoice_added');
  });

  it('keeps each invoice in its own currency, US or Canadian, and refuses anything else', async () => {
    const a = await org('Harbor', 'dana@harbor.example');
    expect((await add(a, { currency: 'CAD', label: 'Module 1' })).currency).toBe('CAD');
    expect((await add(a, { label: 'Module 2' })).currency).toBe('USD');
    await refused(add(a, { currency: 'EUR' }), 'invalid_input');
    await refused(add(a, { amountCents: 0 }), 'invalid_input');
    await refused(add(a, { amountCents: -5 }), 'invalid_input');
    await refused(add(a, { label: '   ' }), 'invalid_input');
    const list = (await db.rpc<any>('admin_list_invoices', { adminId: ADMIN })).invoices;
    expect(list.map((i: any) => [i.label, i.currency]).sort()).toEqual([['Module 1', 'CAD'], ['Module 2', 'USD']]);
  });

  it('a sent invoice needs a link or a file, and its amount and currency stop changing', async () => {
    const a = await org('Harbor', 'dana@harbor.example');
    const bare = await add(a, { link: null });
    await refused(db.rpc('admin_set_invoice_status', { adminId: ADMIN, invoiceId: bare.id, status: 'sent' }), 'invoice_needs_link');
    const file = await invoiceFile(a.org);
    const withFile = await db.rpc<any>('admin_update_invoice', { adminId: ADMIN, invoiceId: bare.id, label: 'Deposit', amountCents: 125000, currency: 'USD', documentId: file });
    expect(withFile.document).toEqual({ id: file, name: 'deposit.pdf' });
    await db.rpc('admin_set_invoice_status', { adminId: ADMIN, invoiceId: bare.id, status: 'sent' });
    await refused(db.rpc('admin_update_invoice', { adminId: ADMIN, invoiceId: bare.id, label: 'Deposit', amountCents: 130000, currency: 'USD', documentId: file }), 'invoice_locked');
    await refused(db.rpc('admin_update_invoice', { adminId: ADMIN, invoiceId: bare.id, label: 'Deposit', amountCents: 125000, currency: 'CAD', documentId: file }), 'invoice_locked');
    const ok = await db.rpc<any>('admin_update_invoice', { adminId: ADMIN, invoiceId: bare.id, label: 'Deposit 25%', amountCents: 125000, currency: 'USD', documentId: file, followUpOn: '2026-12-20' });
    expect(ok).toMatchObject({ label: 'Deposit 25%', followUpOn: '2026-12-20' });
  });

  it('only a draft can be removed; a file must be this client\'s Invoices file', async () => {
    const a = await org('Harbor', 'dana@harbor.example');
    const b = await org('Pine', 'sam@pine.example');
    const inv = await add(a);
    await refused(add(a, { documentId: await invoiceFile(b.org) }), 'not_found');
    await db.rpc('admin_set_invoice_status', { adminId: ADMIN, invoiceId: inv.id, status: 'sent' });
    await refused(db.rpc('admin_remove_invoice', { adminId: ADMIN, invoiceId: inv.id }), 'invoice_locked');
    const draft = await add(a, { label: 'Later' });
    await db.rpc('admin_remove_invoice', { adminId: ADMIN, invoiceId: draft.id });
    expect((await db.rpc<any>('admin_list_invoices', { adminId: ADMIN })).invoices).toHaveLength(1);
  });

  it('puts overdue follow-ups first, using the US Eastern day', async () => {
    const a = await org('Harbor', 'dana@harbor.example');
    const later = await add(a, { label: 'Later', followUpOn: '2026-12-30' });
    const late = await add(a, { label: 'Late', followUpOn: '2026-12-09' });
    for (const i of [later, late]) await db.rpc('admin_set_invoice_status', { adminId: ADMIN, invoiceId: i.id, status: 'sent', now: '2026-12-08T15:00:00Z' });
    const list = (await db.rpc<any>('admin_list_invoices', { adminId: ADMIN, now: '2026-12-10T15:00:00Z' })).invoices;
    expect(list.map((i: any) => [i.label, i.overdue])).toEqual([['Late', true], ['Later', false]]);
    // 01:00 UTC on 10 December is still 9 December in New York: not yet a day past the follow-up date.
    const early = (await db.rpc<any>('admin_list_invoices', { adminId: ADMIN, now: '2026-12-09T01:00:00Z' })).invoices;
    expect(early.find((i: any) => i.label === 'Late').overdue).toBe(false);
  });

  it('a client sees only their own sent and paid invoices, never drafts or another client\'s', async () => {
    const a = await org('Harbor', 'dana@harbor.example');
    const b = await org('Pine', 'sam@pine.example');
    const draft = await add(a, { label: 'Draft one' });
    const sent = await add(a, { label: 'Sent one', currency: 'CAD' });
    await db.rpc('admin_set_invoice_status', { adminId: ADMIN, invoiceId: sent.id, status: 'sent' });
    const other = await add(b, { label: 'Pine invoice' });
    await db.rpc('admin_set_invoice_status', { adminId: ADMIN, invoiceId: other.id, status: 'sent' });
    const mine = (await db.rpc<any>('client_list_invoices', { personId: a.person })).invoices;
    expect(mine.map((i: any) => i.label)).toEqual(['Sent one']);
    expect(mine[0]).toMatchObject({ currency: 'CAD', status: 'sent' });
    expect(mine[0]).not.toHaveProperty('organizationName');
    expect(mine[0]).not.toHaveProperty('followUpOn');
    expect(mine.map((i: any) => i.id)).not.toContain(draft.id);
    expect((await db.rpc<any>('client_list_invoices', { personId: b.person })).invoices.map((i: any) => i.label)).toEqual(['Pine invoice']);
  });

  it('refuses a non-admin, a deactivated client and an unknown project', async () => {
    const a = await org('Harbor', 'dana@harbor.example');
    const nobody = '00000000-0000-4000-8000-0000000000ff';
    await refused(db.rpc('admin_add_invoice', { adminId: nobody, projectId: a.project, label: 'x', amountCents: 100 }), 'forbidden');
    await refused(db.rpc('admin_list_invoices', { adminId: nobody }), 'forbidden');
    await refused(add({ project: nobody }), 'not_found');
    await pg.query(`update portal.people set active = false where id = $1`, [a.person]);
    await refused(db.rpc('client_list_invoices', { personId: a.person }), 'forbidden');
  });

  it('has row security on (closed to browser roles)', async () => {
    const r = await pg.query<{ rowsecurity: boolean }>(`select rowsecurity from pg_tables where schemaname = 'portal' and tablename = 'invoices'`);
    expect(r.rows[0]!.rowsecurity).toBe(true);
  });
});
