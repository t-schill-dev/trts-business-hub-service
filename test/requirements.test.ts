import { PGlite } from '@electric-sql/pglite';
import { beforeEach, describe, expect, it } from 'vitest';
import { DbError } from '../src/lib/db';
import { freshDatabase, PgDb } from './pgDb';

// Requirements and change requests (migration 0053), on the real migrations in an in-memory Postgres.
const ADMIN = '00000000-0000-4000-8000-000000000001';
let pg: PGlite;
let db: PgDb;

async function org(name: string) {
  const o = (await pg.query<{ id: string }>(`insert into portal.organizations (name, people_limit) values ($1, 4) returning id`, [name])).rows[0]!.id;
  const person = async (email: string, display: string) =>
    (await pg.query<{ id: string }>(`insert into portal.people (organization_id, email, display_name) values ($1, $2, $3) returning id`, [o, email, display])).rows[0]!.id;
  const approver = await person(`approver@${name}.example`, `${name} Approver`);
  const member = await person(`member@${name}.example`, `${name} Member`);
  const project = (await pg.query<{ id: string }>(
    `insert into portal.projects (organization_id, name, phase, approver_person_id) values ($1, $2, 'project', $3) returning id`, [o, `${name} course`, approver])).rows[0]!.id;
  return { org: o, approver, member, project };
}
const refused = async (p: Promise<unknown>, reason: string) => {
  const e = await p.then(() => null, (x) => x);
  expect(e).toBeInstanceOf(DbError);
  expect((e as DbError).reason).toBe(reason);
};
let tick = 0;
const addReq = async (person: string, extra: Record<string, unknown> = {}) => {
  // each call a minute later, so the newest-first list puts the new one first
  const now = new Date(Date.UTC(2026, 11, 8, 15, ++tick)).toISOString();
  const r = await db.rpc<any>('client_add_requirement', { personId: person, body: 'A glossary page', now, ...extra });
  return r.requirements[0];
};
const triage = (id: string, status: string, extra: Record<string, unknown> = {}) =>
  db.rpc<any>('admin_triage_requirement', { adminId: ADMIN, requirementId: id, status, now: '2026-12-09T15:00:00Z', ...extra });

beforeEach(async () => {
  pg = await freshDatabase();
  db = new PgDb(pg);
  await pg.query(`insert into portal.admins (id, email, role) values ($1, 'owner@trts.example', 'owner')`, [ADMIN]);
});

describe('requirements', () => {
  it('a client adds a requirement with a link and a file; it starts as New', async () => {
    const a = await org('harbor');
    const file = (await pg.query<{ id: string }>(
      `insert into portal.documents (organization_id, folder, display_name, r2_key, size_bytes, content_type, status, uploaded_by_person)
       values ($1, 'from_client', 'brief.pdf', gen_random_uuid()::text, 10, 'application/pdf', 'ready', $2) returning id`, [a.org, a.member])).rows[0]!.id;
    const r = await addReq(a.member, { links: ['https://example.org/spec'], documentIds: [file] });
    expect(r).toMatchObject({ status: 'new', crNumber: null, crLabel: null, impactNote: null, awaitingApprover: false, submittedByName: 'harbor Member' });
    expect(r.attachments.map((x: any) => x.link ?? x.document.name).sort()).toEqual(['brief.pdf', 'https://example.org/spec']);
    const events = (await pg.query<{ event: string }>(`select event from portal.activity_log where organization_id = $1`, [a.org])).rows.map((x) => x.event);
    expect(events).toContain('requirement_added');
  });

  it('refuses empty text, an insecure link, a file from another client, a closed project', async () => {
    const a = await org('harbor');
    const b = await org('pine');
    const foreign = (await pg.query<{ id: string }>(
      `insert into portal.documents (organization_id, folder, display_name, r2_key, size_bytes, content_type, status, uploaded_by_person)
       values ($1, 'from_client', 'x.pdf', gen_random_uuid()::text, 10, 'application/pdf', 'ready', $2) returning id`, [b.org, b.member])).rows[0]!.id;
    await refused(addReq(a.member, { body: '  ' }), 'invalid_input');
    await refused(addReq(a.member, { links: ['http://insecure.example'] }), 'link_not_allowed');
    await refused(addReq(a.member, { documentIds: [foreign] }), 'not_found');
    await refused(addReq(a.member, { deliverableId: '00000000-0000-4000-8000-0000000000aa' }), 'not_found');
    await pg.query(`update portal.projects set phase = 'closed' where id = $1`, [a.project]);
    await refused(addReq(a.member), 'wrong_phase');
  });

  it('numbers change requests per project: CR-1, CR-2, a number is kept and never reused', async () => {
    const a = await org('harbor');
    const b = await org('pine');
    const r1 = await addReq(a.member, { body: 'One' });
    const r2 = await addReq(a.member, { body: 'Two' });
    const other = await addReq(b.member, { body: 'Elsewhere' });
    await refused(triage(r1.id, 'change_request'), 'impact_note_required');
    expect(await triage(r1.id, 'change_request', { impactNote: '6 extra hours, $900' })).toMatchObject({ crNumber: 1, crLabel: 'CR-1', awaitingApprover: true });
    expect((await triage(r2.id, 'change_request', { impactNote: '2 days, $1,500' })).crLabel).toBe('CR-2');
    expect((await triage(other.id, 'change_request', { impactNote: 'x' })).crLabel).toBe('CR-1');
    // the owner changes their mind, then back again: same number
    expect(await triage(r1.id, 'small')).toMatchObject({ status: 'small', crNumber: 1, awaitingApprover: false });
    expect(await triage(r1.id, 'change_request')).toMatchObject({ crLabel: 'CR-1', impactNote: '6 extra hours, $900' });
    const r3 = await addReq(a.member, { body: 'Three' });
    expect((await triage(r3.id, 'change_request', { impactNote: 'y' })).crLabel).toBe('CR-3');
  });

  it('two change requests at once never take the same number', async () => {
    const a = await org('harbor');
    const ids = [] as string[];
    for (const t of ['A', 'B', 'C', 'D']) ids.push((await addReq(a.member, { body: t })).id);
    const out = await Promise.all(ids.map((id) => triage(id, 'change_request', { impactNote: 'n' })));
    expect(out.map((x) => x.crNumber).sort()).toEqual([1, 2, 3, 4]);
  });

  it('a team member cannot approve; the named approver can, and the decision is logged and kept', async () => {
    const a = await org('harbor');
    const r = await addReq(a.member);
    await refused(db.rpc('client_approve_requirement', { personId: a.approver, requirementId: r.id }), 'wrong_phase');
    await triage(r.id, 'change_request', { impactNote: '4 hours, $600' });
    await refused(db.rpc('client_approve_requirement', { personId: a.member, requirementId: r.id }), 'not_approver');
    const view = await db.rpc<any>('client_list_requirements', { personId: a.member });
    expect(view.isApprover).toBe(false);
    expect((await db.rpc<any>('client_list_requirements', { personId: a.approver })).isApprover).toBe(true);
    const done = await db.rpc<any>('client_approve_requirement', { personId: a.approver, requirementId: r.id, now: '2026-12-10T15:00:00Z' });
    expect(done.requirements[0]).toMatchObject({ awaitingApprover: false, approvedByName: 'harbor Approver', status: 'change_request' });
    const dec = (await pg.query<any>(`select * from portal.requirement_decisions`)).rows;
    expect(dec).toHaveLength(1);
    expect(dec[0]).toMatchObject({ outcome: 'approved', cr_number: 1, impact_note: '4 hours, $600', decided_by_person_id: a.approver });
    const events = (await pg.query<{ event: string }>(`select event from portal.activity_log where organization_id = $1`, [a.org])).rows.map((x) => x.event);
    expect(events).toContain('change_request_approved');
    expect(events).toContain('requirement_status');
    // approving again changes nothing
    await db.rpc('client_approve_requirement', { personId: a.approver, requirementId: r.id });
    expect((await pg.query(`select 1 from portal.requirement_decisions`)).rows).toHaveLength(1);
  });

  it('after approval the note and number are fixed and the only move left is Done; an unapproved CR cannot be Done', async () => {
    const a = await org('harbor');
    const r = await addReq(a.member);
    await triage(r.id, 'change_request', { impactNote: '4 hours' });
    await refused(triage(r.id, 'done'), 'cr_not_approved');
    await db.rpc('client_approve_requirement', { personId: a.approver, requirementId: r.id });
    await refused(triage(r.id, 'small'), 'cr_approved');
    await refused(triage(r.id, 'change_request', { impactNote: 'a different price' }), 'cr_approved');
    expect(await triage(r.id, 'done')).toMatchObject({ status: 'done', crLabel: 'CR-1', impactNote: '4 hours' });
  });

  it('the decision is append-only', async () => {
    const a = await org('harbor');
    const r = await addReq(a.member);
    await triage(r.id, 'change_request', { impactNote: 'x' });
    await db.rpc('client_approve_requirement', { personId: a.approver, requirementId: r.id });
    await expect(pg.query(`update portal.requirement_decisions set impact_note = 'cheaper'`)).rejects.toThrow();
    await expect(pg.query(`delete from portal.requirement_decisions`)).rejects.toThrow();
  });

  it('shows the impact note only on a change request, and comments are append-only from both sides', async () => {
    const a = await org('harbor');
    const r = await addReq(a.member);
    await triage(r.id, 'small', { impactNote: 'ignored for non change requests' });
    expect((await db.rpc<any>('client_list_requirements', { personId: a.member })).requirements[0].impactNote).toBeNull();
    await db.rpc('client_add_requirement_comment', { personId: a.member, requirementId: r.id, body: 'Is this big?' });
    const after = await db.rpc<any>('admin_add_requirement_comment', { adminId: ADMIN, requirementId: r.id, body: 'No, small.' });
    expect(after.comments.map((c: any) => [c.authorKind, c.body])).toEqual([['client', 'Is this big?'], ['owner', 'No, small.']]);
    await expect(pg.query(`update portal.requirement_comments set body = 'x'`)).rejects.toThrow();
    await expect(pg.query(`delete from portal.requirement_comments`)).rejects.toThrow();
    await refused(db.rpc('client_add_requirement_comment', { personId: a.member, requirementId: r.id, body: ' ' }), 'invalid_input');
  });

  it('two clients never see or touch each other\'s requirements', async () => {
    const a = await org('harbor');
    const b = await org('pine');
    const mine = await addReq(a.member, { body: 'Harbor only' });
    await addReq(b.member, { body: 'Pine only' });
    expect((await db.rpc<any>('client_list_requirements', { personId: a.member })).requirements.map((x: any) => x.body)).toEqual(['Harbor only']);
    expect((await db.rpc<any>('client_list_requirements', { personId: b.member })).requirements.map((x: any) => x.body)).toEqual(['Pine only']);
    await refused(db.rpc('client_add_requirement_comment', { personId: b.member, requirementId: mine.id, body: 'hi' }), 'not_found');
    await triage(mine.id, 'change_request', { impactNote: 'x' });
    await refused(db.rpc('client_approve_requirement', { personId: b.approver, requirementId: mine.id }), 'not_found');
    const staff = (await db.rpc<any>('admin_list_requirements', { adminId: ADMIN, organizationId: a.org })).requirements;
    expect(staff.map((x: any) => x.body)).toEqual(['Harbor only']);
    expect((await db.rpc<any>('admin_list_requirements', { adminId: ADMIN })).requirements).toHaveLength(2);
  });

  it('refuses a non-admin and a deactivated client', async () => {
    const a = await org('harbor');
    const r = await addReq(a.member);
    const nobody = '00000000-0000-4000-8000-0000000000ff';
    await refused(db.rpc('admin_list_requirements', { adminId: nobody }), 'forbidden');
    await refused(db.rpc('admin_triage_requirement', { adminId: nobody, requirementId: r.id, status: 'small' }), 'forbidden');
    await refused(triage(r.id, 'rejected'), 'invalid_input');
    await pg.query(`update portal.people set active = false where id = $1`, [a.member]);
    await refused(db.rpc('client_list_requirements', { personId: a.member }), 'forbidden');
  });

  it('has row security on for all four tables', async () => {
    const r = await pg.query<{ rowsecurity: boolean }>(`select rowsecurity from pg_tables where schemaname = 'portal' and tablename in ('requirements','requirement_attachments','requirement_comments','requirement_decisions')`);
    expect(r.rows).toHaveLength(4);
    expect(r.rows.every((x) => x.rowsecurity)).toBe(true);
  });
});
