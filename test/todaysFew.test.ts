import { PGlite } from '@electric-sql/pglite';
import { beforeEach, describe, expect, it } from 'vitest';
import { setup } from './helpers';
import { freshDatabase, PgDb } from './pgDb';

// Today's few (migration 0065): suggestions only.
const OWNER = '00000000-0000-4000-8000-000000000001';
const ASSISTANT = '00000000-0000-4000-8000-000000000002';
const owner = 'owner@trts.example';
const assistant = 'assistant@trts.example';
const NOW = new Date().toISOString(); // log rows are stamped with the real clock
const as = (email: string) => ({ Cookie: `trts_session=tok:user-${email}:aal2`, 'Content-Type': 'application/json' });
let pg: PGlite;
let db: PgDb;
let ctx: ReturnType<typeof setup>;

async function batch(daysAgo: number) {
  return (await pg.query<any>(`insert into portal.import_batches (file_name, created_by, created_at, rows_total) values ('ZZ Test file', $1, $2, 1) returning id`,
    [OWNER, new Date(Date.parse(NOW) - daysAgo * 86400000).toISOString()])).rows[0].id;
}
async function lead(name: string, o: { tags?: string[]; dnc?: boolean; batch?: string | null } = {}) {
  const id = (await pg.query<any>(`insert into portal.organizations (name, lifecycle, people_limit, tags, do_not_contact, import_batch_id) values ($1, 'lead', 3, $2, $3, $4) returning id`,
    [name, o.tags ?? [], o.dnc ?? false, o.batch ?? null])).rows[0].id;
  await pg.query(`insert into portal.crm_contacts (organization_id, name, is_main) values ($1, $2, true)`, [id, `${name} person`]);
  return id;
}
const few = () => db.rpc<any>('crm_todays_few', { now: NOW });

beforeEach(async () => {
  pg = await freshDatabase();
  db = new PgDb(pg);
  await pg.query(`insert into portal.admins (id, email, role) values ($1, $2, 'owner'), ($3, $4, 'assistant')`, [OWNER, owner, ASSISTANT, assistant]);
  ctx = setup({ db });
  ctx.directory.admins.push({ id: OWNER, authUserId: `user-${owner}`, email: owner, role: 'owner' }, { id: ASSISTANT, authUserId: `user-${assistant}`, email: assistant, role: 'assistant' });
  ctx.auth.verifiedFactors.set(`user-${owner}`, 'f1');
  ctx.auth.verifiedFactors.set(`user-${assistant}`, 'f2');
});

describe("Today's few", () => {
  it('ranks by the Fit tag first, then the oldest import, and skips do not contact, clients and people already on the board', async () => {
    const old = await batch(30);
    const recent = await batch(2);
    await lead('ZZ Test Weak old', { tags: ['Fit: Weak'], batch: old });
    await lead('ZZ Test Strong recent', { tags: ['Fit: Strong'], batch: recent });
    await lead('ZZ Test Strong old', { tags: ['Fit: Strong', 'RFP'], batch: old });
    await lead('ZZ Test No fit old', { batch: old });
    await lead('ZZ Test Stop', { tags: ['Fit: Strong'], dnc: true, batch: old });
    const onBoard = await lead('ZZ Test On board', { tags: ['Fit: Strong'], batch: old });
    await db.rpc('crm_add_to_pipeline', { adminId: OWNER, organizationIds: [onBoard], now: NOW });
    await pg.query(`insert into portal.organizations (name, lifecycle, people_limit, tags) values ('ZZ Test Client', 'client', 3, array['Fit: Strong'])`);
    const r = await few();
    expect(r.items.map((i: any) => i.name)).toEqual(['ZZ Test Strong old', 'ZZ Test Strong recent', 'ZZ Test Weak old', 'ZZ Test No fit old']);
    expect(r.items[0]).toMatchObject({ fit: 'Fit: Strong', contactName: 'ZZ Test Strong old person' });
    expect(r).toMatchObject({ limit: 5, addedToday: 0 });
  });

  it('shows at most 5, and adding one puts it on New, logs it, and counts toward the daily 5', async () => {
    for (let i = 0; i < 8; i++) await lead(`ZZ Test ${i}`, { tags: ['Fit: Strong'] });
    expect((await few()).items).toHaveLength(5);
    const first = (await few()).items[0].organizationId;
    const r = await db.rpc<any>('crm_add_todays_few', { adminId: OWNER, organizationId: first, now: NOW });
    expect(r).toMatchObject({ added: 1, stage: 'to_contact' });
    const after = await few();
    expect(after.addedToday).toBe(1);
    expect(after.items).toHaveLength(4);
    expect(after.items.map((i: any) => i.organizationId)).not.toContain(first);
    for (const i of after.items) await db.rpc('crm_add_todays_few', { adminId: OWNER, organizationId: i.organizationId, now: NOW });
    const done = await few();
    expect(done.items).toEqual([]);
    expect(done.addedToday).toBe(5);
  });

  it('adds only someone on the list, only the owner, and nobody is added by looking at the list', async () => {
    const a = await lead('ZZ Test A');
    expect((await pg.query<any>(`select count(*)::int n from portal.crm_deals`)).rows[0].n).toBe(0);
    await few();
    expect((await pg.query<any>(`select count(*)::int n from portal.crm_deals`)).rows[0].n).toBe(0);
    const stop = await lead('ZZ Test Stop', { dnc: true });
    await expect(db.rpc('crm_add_todays_few', { adminId: OWNER, organizationId: stop, now: NOW })).rejects.toMatchObject({ reason: 'not_found' });
    await expect(db.rpc('crm_add_todays_few', { adminId: ASSISTANT, organizationId: a, now: NOW })).rejects.toMatchObject({ reason: 'not_owner' });
  });

  it('the API: the assistant reads the list, only the owner adds', async () => {
    const a = await lead('ZZ Test A');
    const get = (who: string) => ctx.call('/api/admin/crm/todays-few', { headers: as(who) });
    expect((await get(assistant)).status).toBe(200);
    const post = (who: string) => ctx.call('/api/admin/crm/todays-few/add', { method: 'POST', headers: as(who), body: JSON.stringify({ organizationId: a }) });
    expect((await post(assistant)).status).toBe(403);
    const ok = await post(owner);
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ added: 1 });
  });
});
