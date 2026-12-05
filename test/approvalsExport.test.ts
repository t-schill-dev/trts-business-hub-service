import { PGlite } from '@electric-sql/pglite';
import { beforeEach, describe, expect, it } from 'vitest';
import { toCsv } from '../src/lib/csv';
import { setup } from './helpers';
import { freshDatabase, PgDb } from './pgDb';

// Approval record export (R38, migration 0056).
const OWNER = '00000000-0000-4000-8000-000000000001';
const ASSISTANT = '00000000-0000-4000-8000-000000000002';
const owner = 'owner@trts.example';
const assistant = 'assistant@trts.example';
const as = (email: string, aal = 'aal2') => ({ Cookie: `trts_session=tok:user-${email}:${aal}` });
let pg: PGlite;
let db: PgDb;
let ctx: ReturnType<typeof setup>;

async function seed(name: string) {
  const o = (await pg.query<{ id: string }>(`insert into portal.organizations (name, people_limit) values ($1, 3) returning id`, [name])).rows[0]!.id;
  const approver = (await pg.query<{ id: string }>(`insert into portal.people (organization_id, email, display_name) values ($1, $2, $3) returning id`, [o, `a@${name}.example`, `${name} Approver`])).rows[0]!.id;
  const project = (await pg.query<{ id: string }>(`insert into portal.projects (organization_id, name, approver_person_id) values ($1, $2, $3) returning id`, [o, `${name} course`, approver])).rows[0]!.id;
  await db.rpc('admin_move_to_project_phase', { adminId: OWNER, projectId: project });
  const design = (await pg.query<{ id: string }>(`select id from portal.deliverables where project_id = $1 limit 1`, [project])).rows[0]!.id;
  const doc = (await pg.query<{ id: string }>(
    `insert into portal.documents (organization_id, folder, display_name, r2_key, size_bytes, content_type, status, uploaded_by_admin, ready_at)
     values ($1, 'from_owner', $2, $3, 10, 'application/pdf', 'ready', $4, now()) returning id`, [o, `${name}-design-v1.pdf`, `k-${name}`, OWNER])).rows[0]!.id;
  await db.rpc('admin_post_round', { adminId: OWNER, deliverableId: design, documentId: doc, now: '2026-12-01T15:00:00Z' });
  const round = (await pg.query<{ id: string }>(`select id from portal.deliverable_rounds where organization_id = $1`, [o])).rows[0]!.id;
  return { org: o, approver, project, round };
}

beforeEach(async () => {
  pg = await freshDatabase();
  db = new PgDb(pg);
  await pg.query(`insert into portal.admins (id, email, role) values ($1, $2, 'owner'), ($3, $4, 'assistant')`, [OWNER, owner, ASSISTANT, assistant]);
  ctx = setup({ db });
  ctx.directory.admins.push({ id: OWNER, authUserId: `user-${owner}`, email: owner, role: 'owner' }, { id: ASSISTANT, authUserId: `user-${assistant}`, email: assistant, role: 'assistant' });
  ctx.auth.verifiedFactors.set(`user-${owner}`, 'f1');
  ctx.auth.verifiedFactors.set(`user-${assistant}`, 'f2');
});

describe('csv writer', () => {
  it('quotes commas, quotes and line breaks, and defuses spreadsheet formulas', () => {
    expect(toCsv(['a', 'b'], [['x,y', 'say "hi"'], ['=1+1', '@cmd'], ['+1', '-1'], [null, 'two\nlines']])).toBe(
      'a,b\r\n"x,y","say ""hi"""\r\n\'=1+1,\'@cmd\r\n\'+1,\'-1\r\n,"two\nlines"\r\n',
    );
  });
});

describe('approval export', () => {
  it('the owner downloads one client\'s approvals, change requests and activity as CSV, and the export is logged', async () => {
    const a = await seed('harbor');
    const b = await seed('pine');
    await db.rpc('client_decide_round', { personId: a.approver, roundId: a.round, outcome: 'approved', comment: 'Looks good, thank you', now: '2026-12-03T15:00:00Z' });
    await db.rpc('client_decide_round', { personId: b.approver, roundId: b.round, outcome: 'approved', comment: 'PINE-ONLY', now: '2026-12-03T15:00:00Z' });
    const added = await db.rpc<any>('client_add_requirement', { personId: a.approver, body: 'A glossary page', now: '2026-12-04T15:00:00Z' });
    await db.rpc('admin_triage_requirement', { adminId: OWNER, requirementId: added.requirements[0].id, status: 'change_request', impactNote: 'About 4 hours, USD 600', now: '2026-12-04T16:00:00Z' });
    await db.rpc('client_approve_requirement', { personId: a.approver, requirementId: added.requirements[0].id, now: '2026-12-05T15:00:00Z' });

    const res = await ctx.call(`/api/admin/clients/${a.org}/approvals.csv`, { headers: as(owner) });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/csv');
    expect(res.headers.get('content-disposition')).toContain('attachment');
    const csv = await res.text();
    expect(csv.split('\r\n')[0]).toBe('Section,When,Who,What,Round,Result,Shown,Note');
    expect(csv).toContain('Approval');
    expect(csv).toContain('harbor Approver');
    expect(csv).toContain('harbor-design-v1.pdf'); // the file the approver was shown
    expect(csv).toContain('"Looks good, thank you"');
    expect(csv).toContain('CR-1 A glossary page');
    expect(csv).toContain('About 4 hours, USD 600');
    expect(csv).toContain('Activity');
    // another client's record is never in it
    expect(csv).not.toContain('PINE-ONLY');
    expect(csv).not.toContain('pine-design');
    const logged = (await pg.query<{ event: string; organization_id: string }>(`select event, organization_id from portal.activity_log where event = 'approvals_exported'`)).rows;
    expect(logged).toEqual([{ event: 'approvals_exported', organization_id: a.org }]);
  });

  it('only the owner can download it; the assistant, a signed-out visitor and a client cannot', async () => {
    const a = await seed('harbor');
    ctx.directory.people.push({ id: a.approver, organizationId: a.org, authUserId: 'user-ca', email: 'a@harbor.example', displayName: 'A' });
    const url = `/api/admin/clients/${a.org}/approvals.csv`;
    expect((await ctx.call(url, { headers: as(assistant) })).status).toBe(403);
    expect((await ctx.call(url)).status).toBe(401);
    expect((await ctx.call(url, { headers: as('ca', 'aal1') })).status).toBeGreaterThanOrEqual(401);
    expect((await ctx.call(`/api/admin/clients/00000000-0000-4000-8000-0000000000ff/approvals.csv`, { headers: as(owner) })).status).toBe(404);
    expect((await pg.query(`select 1 from portal.activity_log where event = 'approvals_exported'`)).rows).toHaveLength(0);
  });
});
