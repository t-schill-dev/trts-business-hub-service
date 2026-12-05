import { PGlite } from '@electric-sql/pglite';
import { beforeEach, describe, expect, it } from 'vitest';
import { toCsv } from '../src/lib/csv';
import { pdfText, tableToPdf, wrap } from '../src/lib/pdf';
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

  it('the owner downloads the same record as a PDF, it is logged, and another client is never in it', async () => {
    const a = await seed('harbor');
    const b = await seed('pine');
    await db.rpc('client_decide_round', { personId: a.approver, roundId: a.round, outcome: 'approved', comment: 'Looks good (really) \\ thanks', now: '2026-12-03T15:00:00Z' });
    await db.rpc('client_decide_round', { personId: b.approver, roundId: b.round, outcome: 'approved', comment: 'PINE-ONLY', now: '2026-12-03T15:00:00Z' });
    const res = await ctx.call(`/api/admin/clients/${a.org}/approvals.pdf`, { headers: as(owner) });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/pdf');
    expect(res.headers.get('content-disposition')).toContain('approvals.pdf');
    const text = Buffer.from(await res.arrayBuffer()).toString('latin1');
    expect(text.startsWith('%PDF-1.4')).toBe(true);
    expect(text.trimEnd().endsWith('%%EOF')).toBe(true);
    expect(text).toContain('Approval record');
    expect(text).toContain('harbor-design-v1.pdf');
    expect(text).toContain('Looks good');
    expect(text).not.toContain('PINE-ONLY');
    expect(text).not.toContain('pine-design');
    // nothing that can run: no scripts, links, actions, forms or attachments
    for (const bad of ['/JavaScript', '/JS', '/OpenAction', '/AA', '/Launch', '/URI', '/EmbeddedFile', '/AcroForm', '/Annots']) expect(text).not.toContain(bad);
    const logged = (await pg.query<{ organization_id: string }>(`select organization_id from portal.activity_log where event = 'approvals_exported'`)).rows;
    expect(logged).toEqual([{ organization_id: a.org }]);
  });

  it('the PDF is refused for the assistant, a signed-out visitor and a weak sign-in, and nothing is logged', async () => {
    const a = await seed('harbor');
    const url = `/api/admin/clients/${a.org}/approvals.pdf`;
    expect((await ctx.call(url, { headers: as(assistant) })).status).toBe(403);
    expect((await ctx.call(url)).status).toBe(401);
    expect((await ctx.call(url, { headers: as(owner, 'aal1') })).status).toBeGreaterThanOrEqual(401);
    expect((await pg.query(`select 1 from portal.activity_log where event = 'approvals_exported'`)).rows).toHaveLength(0);
  });
});

describe('pdf writer', () => {
  it('escapes brackets and backslashes, keeps Latin-1 and replaces the rest', () => {
    expect(pdfText('a(b)c\\d')).toBe('a\\(b\\)c\\\\d');
    expect(pdfText('=cmd|calc')).toBe('=cmd|calc');
    expect(pdfText('caf\u00e9 \u2603')).toBe('caf\\351 ?');
    expect(pdfText('line\nbreak')).toBe('line break');
  });
  it('a cell that tries to close the string and add an action stays plain text', () => {
    const evil = ') Tj ET /S /JavaScript /JS (app.alert(1)';
    const pdf = Buffer.from(tableToPdf({ title: 'T', header: ['A'], widths: [1], rows: [[evil]] })).toString('latin1');
    // every text line in the content is exactly one well-formed string: unescaped brackets only at its two ends
    const textLines = pdf.split('\n').filter((l: string) => l.startsWith('BT '));
    expect(textLines.length).toBeGreaterThan(2);
    for (const l of textLines) expect(l).toMatch(/^BT \/F[12] [\d.]+ Tf [\d.]+ [\d.]+ Td \((?:[^()\\]|\\.)*\) Tj ET$/);
  });
  it('wraps long text and starts a new page when the rows run out of room', () => {
    expect(wrap('aaaa bbbb cccc', 9)).toEqual(['aaaa bbbb', 'cccc']);
    expect(wrap('x'.repeat(25), 10)).toEqual(['xxxxxxxxxx', 'xxxxxxxxxx', 'xxxxx']);
    const rows = Array.from({ length: 120 }, (_, i) => [`row ${i}`]);
    const pdf = Buffer.from(tableToPdf({ title: 'T', header: ['A'], widths: [1], rows })).toString('latin1');
    expect(pdf).toMatch(/\/Count (\d+)/);
    expect(Number(/\/Count (\d+)/.exec(pdf)![1])).toBeGreaterThan(1);
  });
});
