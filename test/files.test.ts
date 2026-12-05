import { PGlite } from '@electric-sql/pglite';
import { beforeEach, describe, expect, it } from 'vitest';
import { setup, testEnv } from './helpers';
import { createApp } from '../src/app';
import { freshDatabase, PgDb } from './pgDb';
import { runFileExpiry } from '../src/lib/fileExpiry';

// Files (Phase 4): upload, complete, download, log. Real migrations on an in-memory Postgres,
// storage replaced by an in-memory fake.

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


const pdf = (n = 100) => {
  const b = new Uint8Array(n);
  b.set([0x25, 0x50, 0x44, 0x46]);
  return b;
};
const up = (email: string | null, body: unknown) =>
  ctx.post('/api/me/files/upload', body, as(email!));

async function upload(email: string, name: string, bytes: Uint8Array) {
  const r = await up(email, { name, size: bytes.length });
  expect(r.status).toBe(201);
  const j = await json(r);
  const key = new URL(j.uploadUrl).pathname.split('/up/')[1]!;
  ctx.storage.objects.set(key, bytes);
  return { documentId: j.documentId as string, key };
}

describe('files', () => {
  it('a client uploads a PDF, then sees it and downloads it; the download is logged', async () => {
    const { organizationId } = await addClient('Harbor Health', harbor);
    const { documentId } = await upload('dana@harbor.example', 'Handbook.pdf', pdf());
    // pending until completed
    expect((await json(await ctx.call('/api/me/files', { headers: as('dana@harbor.example') }))).files).toEqual([]);
    expect((await ctx.post(`/api/me/files/${documentId}/complete`, {}, as('dana@harbor.example'))).status).toBe(200);
    const list = await json(await ctx.call('/api/me/files', { headers: as('lee@harbor.example') }));
    expect(list.files).toEqual([expect.objectContaining({ name: 'Handbook.pdf', folder: 'from_client', readOnly: false })]);
    const d = await ctx.call(`/api/me/files/${documentId}/download`, { headers: as('lee@harbor.example') });
    expect(d.status).toBe(200);
    expect((await json(d)).url).toContain('https://r2.test/down/');
    const log = await json(await ctx.call(`/api/admin/clients/${organizationId}/downloads`, { headers: admin }));
    expect(log.downloads).toEqual([expect.objectContaining({ name: 'Handbook.pdf', by: 'Lee Park' })]);
  });

  it('files say which project they are in, and files added before a project exists move onto it', async () => {
    const { organizationId } = await addClient('Harbor Health', harbor);
    const { documentId } = await upload('dana@harbor.example', 'Handbook.pdf', pdf());
    await ctx.post(`/api/me/files/${documentId}/complete`, {}, as('dana@harbor.example'));
    const list = await json(await ctx.call('/api/me/files', { headers: as('dana@harbor.example') }));
    expect(list.files[0]).toMatchObject({ projectName: expect.any(String), projectPhase: 'onboarding' });
    const first = list.files[0].projectId as string;

    // A file with no project (a proposal sent while they were still a lead) ...
    await pg.query(
      `insert into portal.documents (organization_id, folder, display_name, r2_key, size_bytes, content_type, status, uploaded_by_admin, ready_at)
       values ($1, 'from_owner', 'Proposal.pdf', 'k-lead', 10, 'application/pdf', 'ready', $2, now())`,
      [organizationId, ADMIN_ID],
    );
    // ... moves onto the next project that is created for that organization.
    await pg.query(`update portal.projects set phase = 'closed' where id = $1`, [first]);
    await pg.query(`insert into portal.projects (organization_id, name) values ($1, 'Second course')`, [organizationId]);
    const after = await pg.query<{ name: string; project: string }>(
      `select d.display_name as name, p.name as project from portal.documents d join portal.projects p on p.id = d.project_id
        where d.organization_id = $1 order by d.display_name`,
      [organizationId],
    );
    expect(after.rows.find((r) => r.name === 'Proposal.pdf')?.project).toBe('Second course');
    // Earlier project files stay with the earlier project.
    expect(after.rows.find((r) => r.name === 'Handbook.pdf')?.project).not.toBe('Second course');
  });

  it('files are deleted 6 months after their project closes; the record stays and the download stops', async () => {
    const { organizationId } = await addClient('Harbor Health', harbor);
    const { documentId, key } = await upload('dana@harbor.example', 'Handbook.pdf', pdf());
    await ctx.post(`/api/me/files/${documentId}/complete`, {}, as('dana@harbor.example'));
    const open = await json(await ctx.call('/api/me/files', { headers: as('dana@harbor.example') }));
    expect(open.files[0].expiresAt).toBeNull();

    await pg.query(`update portal.projects set phase = 'closed' where organization_id = $1`, [organizationId]);
    const closed = await json(await ctx.call('/api/me/files', { headers: as('dana@harbor.example') }));
    expect(closed.files[0].expiresAt).toEqual(expect.any(String));

    const deps = { ...ctx.deps };
    const soon = new Date(Date.now() + 5 * 30 * 24 * 3600 * 1000);
    expect(await runFileExpiry({ ...deps, now: () => soon })).toBe(0);
    expect(ctx.storage.objects.has(key)).toBe(true);

    const later = new Date(Date.now() + 190 * 24 * 3600 * 1000);
    expect(await runFileExpiry({ ...deps, now: () => later })).toBe(1);
    expect(ctx.storage.objects.has(key)).toBe(false);
    expect(await runFileExpiry({ ...deps, now: () => later })).toBe(0);

    const after = await json(await ctx.call('/api/me/files', { headers: as('dana@harbor.example') }));
    expect(after.files[0]).toMatchObject({ name: 'Handbook.pdf', projectPhase: 'closed', expiredAt: expect.any(String) });
    expect((await ctx.call(`/api/me/files/${documentId}/download`, { headers: as('dana@harbor.example') })).status).toBe(404);
  });

  it('refuses types that are not accepted, and a file whose content does not match its name', async () => {
    await addClient('Harbor Health', harbor);
    expect((await up('dana@harbor.example', { name: 'run.exe', size: 10 })).status).toBe(400);
    const { documentId, key } = await upload('dana@harbor.example', 'Fake.pdf', new Uint8Array(50).fill(7));
    const r = await ctx.post(`/api/me/files/${documentId}/complete`, {}, as('dana@harbor.example'));
    expect(r.status).toBe(422);
    expect(ctx.storage.objects.has(key)).toBe(false);
    expect((await json(await ctx.call('/api/me/files', { headers: as('dana@harbor.example') }))).files).toEqual([]);
  });

  it('accepts a file of exactly 1 GiB and refuses one byte more', async () => {
    await addClient('Harbor Health', harbor);
    const GiB = 1024 * 1024 * 1024;
    expect((await up('dana@harbor.example', { name: 'Big.pdf', size: GiB })).status).toBe(201);
    const over = await up('dana@harbor.example', { name: 'Bigger.pdf', size: GiB + 1 });
    expect(over.status).toBeGreaterThanOrEqual(400);
    expect(over.status).toBeLessThan(500);
    expect((await up('dana@harbor.example', { name: 'Empty.pdf', size: 0 })).status).toBeLessThan(500);
  });

  it('refuses a file whose size differs from what was promised', async () => {
    await addClient('Harbor Health', harbor);
    const r = await up('dana@harbor.example', { name: 'A.pdf', size: 500 });
    const j = await json(r);
    ctx.storage.objects.set(new URL(j.uploadUrl).pathname.split('/up/')[1]!, pdf(100));
    expect((await ctx.post(`/api/me/files/${j.documentId}/complete`, {}, as('dana@harbor.example'))).status).toBe(422);
  });

  it('a client removes their own file: it leaves the list and the stored object is deleted; others cannot', async () => {
    await addClient('Harbor Health', harbor);
    await addClient('Pine Camp', [{ displayName: 'Sam Cole', email: 'sam@pine.example' }]);
    const { documentId, key } = await upload('dana@harbor.example', 'Mine.pdf', pdf());
    await ctx.post(`/api/me/files/${documentId}/complete`, {}, as('dana@harbor.example'));
    // another organization cannot remove it
    expect((await ctx.send('DELETE', `/api/me/files/${documentId}`, undefined, as('sam@pine.example'))).status).toBe(404);
    expect(ctx.storage.objects.has(key)).toBe(true);
    // a colleague at the same organization cannot: only the person who added it
    expect((await ctx.send('DELETE', `/api/me/files/${documentId}`, undefined, as('lee@harbor.example'))).status).toBe(404);
    expect((await ctx.send('DELETE', `/api/me/files/${documentId}`, undefined, as('dana@harbor.example'))).status).toBe(200);
    expect((await json(await ctx.call('/api/me/files', { headers: as('dana@harbor.example') }))).files).toEqual([]);
    expect(ctx.storage.objects.has(key)).toBe(false);
    expect((await ctx.call(`/api/me/files/${documentId}/download`, { headers: as('dana@harbor.example') })).status).toBe(404);
    expect((await ctx.send('DELETE', `/api/me/files/${documentId}`, undefined, as('dana@harbor.example'))).status).toBe(404);
  });

  it('a client cannot remove a signed or owner file; the owner Remove deletes the stored object', async () => {
    const { organizationId } = await addClient('Harbor Health', harbor);
    const r = await ctx.post(`/api/admin/clients/${organizationId}/files/upload`, { name: 'Signed.pdf', size: 100, folder: 'signed' }, admin);
    const j = await json(r);
    const key = new URL(j.uploadUrl).pathname.split('/up/')[1]!;
    ctx.storage.objects.set(key, pdf(100));
    await ctx.post(`/api/admin/files/${j.documentId}/complete`, {}, admin);
    expect((await ctx.send('DELETE', `/api/me/files/${j.documentId}`, undefined, as('dana@harbor.example'))).status).toBe(404);
    expect(ctx.storage.objects.has(key)).toBe(true);
    expect((await ctx.send('DELETE', `/api/admin/files/${j.documentId}`, undefined, admin)).status).toBe(200);
    expect(ctx.storage.objects.has(key)).toBe(false);
  });

  it('one client can never list, download or complete another client\'s file', async () => {
    await addClient('Harbor Health', harbor);
    await addClient('Pine Camp', [{ displayName: 'Sam Cole', email: 'sam@pine.example' }]);
    const { documentId } = await upload('dana@harbor.example', 'Private.pdf', pdf());
    await ctx.post(`/api/me/files/${documentId}/complete`, {}, as('dana@harbor.example'));
    expect((await json(await ctx.call('/api/me/files', { headers: as('sam@pine.example') }))).files).toEqual([]);
    expect((await ctx.call(`/api/me/files/${documentId}/download`, { headers: as('sam@pine.example') })).status).toBe(404);
    const other = await upload('dana@harbor.example', 'Two.pdf', pdf());
    expect((await ctx.post(`/api/me/files/${other.documentId}/complete`, {}, as('sam@pine.example'))).status).toBe(404);
    expect((await ctx.post(`/api/me/files/${other.documentId}/complete`, {}, as('lee@harbor.example'))).status).toBe(404);
  });

  it('signed documents: only the owner adds them, clients can read but not remove', async () => {
    const { organizationId } = await addClient('Harbor Health', harbor);
    const r = await ctx.post(`/api/admin/clients/${organizationId}/files/upload`, { name: 'Signed agreement.pdf', size: 100, folder: 'signed' }, admin);
    expect(r.status).toBe(201);
    const j = await json(r);
    ctx.storage.objects.set(new URL(j.uploadUrl).pathname.split('/up/')[1]!, pdf(100));
    expect((await ctx.post(`/api/admin/files/${j.documentId}/complete`, {}, admin)).status).toBe(200);
    const list = await json(await ctx.call('/api/me/files', { headers: as('dana@harbor.example') }));
    expect(list.files).toEqual([expect.objectContaining({ folder: 'signed', readOnly: true })]);
    // a client cannot start an owner upload or remove anything
    expect((await ctx.post(`/api/admin/clients/${organizationId}/files/upload`, { name: 'x.pdf', size: 10, folder: 'signed' }, as('dana@harbor.example'))).status).toBe(403);
    expect((await ctx.send('DELETE', `/api/admin/files/${j.documentId}`, undefined, as('dana@harbor.example'))).status).toBe(403);
    expect((await ctx.send('DELETE', `/api/admin/files/${j.documentId}`, undefined, admin)).status).toBe(200);
    expect((await json(await ctx.call('/api/me/files', { headers: as('dana@harbor.example') }))).files).toEqual([]);
  });

  it('answers 503 when storage is not set up', async () => {
    await addClient('Harbor Health', harbor);
    (ctx.deps as any).storage = null;
    const res = await up('dana@harbor.example', { name: 'A.pdf', size: 10 });
    expect(res.status).toBe(503);
    const body = await json(res);
    // A local copy (the tests run as local) tells the person to use UAT; deployed environments keep the real check.
    expect(body.error).toBe('storage_local_only');
    const deployedApp = createApp(() => ctx.deps);
    const deployed = await json(
      await deployedApp.request(
        '/api/me/files/upload',
        { method: 'POST', headers: { 'Content-Type': 'application/json', ...as('dana@harbor.example') }, body: JSON.stringify({ name: 'A.pdf', size: 10 }) },
        { ...testEnv, ENVIRONMENT: 'uat', R2_ACCESS_KEY_ID: '', R2_SECRET_ACCESS_KEY: '' },
      ),
    );
    expect(deployed.error).toBe('storage_unavailable');
    expect(Array.isArray(deployed.missing)).toBe(true);
    expect(JSON.stringify(deployed)).not.toMatch(/acct|bucket/);
  });
});

describe('proposal and signed agreement uploads', () => {
  async function ownerUpload(organizationId: string, name: string, purpose: string) {
    const r = await ctx.post(`/api/admin/clients/${organizationId}/files/upload`, { name, size: 100, purpose }, admin);
    expect(r.status).toBe(201);
    const j = await json(r);
    ctx.storage.objects.set(new URL(j.uploadUrl).pathname.split('/up/')[1]!, pdf(100));
    expect((await ctx.post(`/api/admin/files/${j.documentId}/complete`, {}, admin)).status).toBe(200);
    return j.documentId as string;
  }

  it('the proposal appears for the client and moves the open deal to Proposal sent', async () => {
    const { organizationId } = await addClient('Harbor Health', harbor);
    await pg.query(`insert into portal.crm_deals (organization_id, title, stage) values ($1, 'Course', 'in_conversation')`, [organizationId]);
    expect((await json(await ctx.call('/api/me/proposal', { headers: as('dana@harbor.example') }))).proposal).toBeNull();
    await ownerUpload(organizationId, 'Proposal.pdf', 'proposal');
    const p = await json(await ctx.call('/api/me/proposal', { headers: as('lee@harbor.example') }));
    expect(p.proposal).toEqual(expect.objectContaining({ name: 'Proposal.pdf' }));
    const deal = await pg.query<{ stage: string; proposal_sent_at: string | null }>(`select stage, proposal_sent_at from portal.crm_deals where organization_id = $1`, [organizationId]);
    expect(deal.rows[0]!.stage).toBe('proposal_sent');
    expect(deal.rows[0]!.proposal_sent_at).not.toBeNull();
  });

  it('the signed agreement ticks the agreement step and leaves the deal alone', async () => {
    const { organizationId } = await addClient('Harbor Health', harbor);
    await pg.query(`insert into portal.crm_deals (organization_id, title, stage) values ($1, 'Course', 'proposal_sent')`, [organizationId]);
    await ownerUpload(organizationId, 'Agreement signed.pdf', 'signed_agreement');
    const step = await pg.query<{ status: string }>(`select s.status from portal.steps s join portal.projects p on p.id = s.project_id where p.organization_id = $1 and s.link_slot = 'agreement'`, [organizationId]);
    expect(step.rows[0]!.status).toBe('done');
    const deal = await pg.query<{ stage: string }>(`select stage from portal.crm_deals where organization_id = $1`, [organizationId]);
    expect(deal.rows[0]!.stage).toBe('proposal_sent');
    const files = await json(await ctx.call('/api/me/files', { headers: as('dana@harbor.example') }));
    expect(files.files).toEqual([expect.objectContaining({ folder: 'signed', readOnly: true })]);
  });

  it('a client cannot read another client\'s proposal', async () => {
    const a = await addClient('Harbor Health', harbor);
    await addClient('Pine Camp', [{ displayName: 'Sam Cole', email: 'sam@pine.example' }]);
    await ownerUpload(a.organizationId, 'Proposal.pdf', 'proposal');
    expect((await json(await ctx.call('/api/me/proposal', { headers: as('sam@pine.example') }))).proposal).toBeNull();
  });
});
