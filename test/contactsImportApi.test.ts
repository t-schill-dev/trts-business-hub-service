import { PGlite } from '@electric-sql/pglite';
import { beforeEach, describe, expect, it } from 'vitest';
import { setup } from './helpers';
import { freshDatabase, PgDb } from './pgDb';

// Contacts import API (0061): the owner checks, imports and undoes; the assistant sees the list only.
const owner = 'owner@trts.example';
const assistant = 'assistant@trts.example';
const ADMIN_ID = '00000000-0000-4000-8000-000000000001';
const ASSISTANT_ID = '00000000-0000-4000-8000-000000000002';
const admin = { Cookie: `trts_session=tok:user-${owner}:aal2` };
const asst = { Cookie: `trts_session=tok:user-${assistant}:aal2` };
let pg: PGlite;
let ctx: ReturnType<typeof setup>;
const json = async (res: Response) => (await res.json()) as any;
const send = (method: string, path: string, data: unknown, headers: Record<string, string>) =>
  ctx.call(path, { method, headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
const rows = [
  { line: 2, organization: 'Harbor Schools', contactName: 'Dana Lee', email: 'dana@harbor.example', stage: 'contacted', tags: ['Fit: Strong'] },
  { line: 3, organization: 'Form Only', contactName: 'Sam' },
  { line: 4, organization: 'Bad Date', followUpOn: 'next week' },
];

beforeEach(async () => {
  pg = await freshDatabase();
  await pg.query(`insert into portal.admins (id, email, role) values ($1, $2, 'owner'), ($3, $4, 'assistant')`, [ADMIN_ID, owner, ASSISTANT_ID, assistant]);
  ctx = setup({ db: new PgDb(pg) });
  ctx.directory.admins.push({ id: ADMIN_ID, authUserId: `user-${owner}`, email: owner, role: 'owner' }, { id: ASSISTANT_ID, authUserId: `user-${assistant}`, email: assistant, role: 'assistant' });
  ctx.auth.verifiedFactors.set(`user-${owner}`, 'factor-1');
  ctx.auth.verifiedFactors.set(`user-${assistant}`, 'factor-2');
});

describe('contacts import API', () => {
  it('checks first (dry run by default), then imports, lists and undoes', async () => {
    const check = await send('POST', '/api/admin/crm/imports', { fileName: 'macro.csv', rows }, admin);
    expect(check.status).toBe(200);
    const c = await json(check);
    expect(c).toMatchObject({ dryRun: true, batchId: null, summary: { add: 2, problem: 1, deals: 0 } });
    expect(c.rows[2]).toMatchObject({ line: 4, status: 'problem', problems: ['bad_date'] });

    const done = await send('POST', '/api/admin/crm/imports', { fileName: 'macro.csv', dryRun: false, rows }, admin);
    expect(done.status).toBe(201);
    const d = await json(done);
    expect(d.summary).toMatchObject({ add: 2, organizations: 2, contacts: 2, deals: 1 });

    const list = await json(await ctx.call('/api/admin/crm/imports', { headers: asst }));
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ id: d.batchId, fileName: 'macro.csv', organizationsAdded: 2, canUndo: true });

    const undo = await send('POST', `/api/admin/crm/imports/${d.batchId}/undo`, {}, admin);
    expect(undo.status).toBe(200);
    expect(await json(undo)).toEqual({ removed: 2, kept: [] });
    expect((await send('POST', `/api/admin/crm/imports/${d.batchId}/undo`, {}, admin)).status).toBe(409);
  });

  it('refuses the assistant, and a request with no rows', async () => {
    expect((await send('POST', '/api/admin/crm/imports', { fileName: 'a.csv', rows }, asst)).status).toBe(403);
    expect((await send('POST', '/api/admin/crm/imports', { fileName: 'a.csv', rows: [] }, admin)).status).toBe(400);
    const d = await json(await send('POST', '/api/admin/crm/imports', { fileName: 'a.csv', dryRun: false, rows }, admin));
    expect((await send('POST', `/api/admin/crm/imports/${d.batchId}/undo`, {}, asst)).status).toBe(403);
  });
});
