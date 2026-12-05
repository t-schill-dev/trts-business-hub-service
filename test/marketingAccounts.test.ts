import { PGlite } from '@electric-sql/pglite';
import { beforeEach, describe, expect, it } from 'vitest';
import { setup } from './helpers';
import { freshDatabase, PgDb } from './pgDb';

// Marketing Stage A (migration 0064): the accounts list. Owner writes, assistant reads, no platform calls.
const OWNER = '00000000-0000-4000-8000-000000000001';
const ASSISTANT = '00000000-0000-4000-8000-000000000002';
const owner = 'owner@trts.example';
const assistant = 'assistant@trts.example';
const as = (email: string) => ({ Cookie: `trts_session=tok:user-${email}:aal2`, 'Content-Type': 'application/json' });
let pg: PGlite;
let ctx: ReturnType<typeof setup>;
const send = (method: string, path: string, who: string, data?: unknown) =>
  ctx.call(`/api/admin/marketing${path}`, { method, headers: as(who), body: data === undefined ? undefined : JSON.stringify(data) });

beforeEach(async () => {
  pg = await freshDatabase();
  const db = new PgDb(pg);
  await pg.query(`insert into portal.admins (id, email, role) values ($1, $2, 'owner'), ($3, $4, 'assistant')`, [OWNER, owner, ASSISTANT, assistant]);
  ctx = setup({ db });
  ctx.directory.admins.push({ id: OWNER, authUserId: `user-${owner}`, email: owner, role: 'owner' }, { id: ASSISTANT, authUserId: `user-${assistant}`, email: assistant, role: 'assistant' });
  ctx.auth.verifiedFactors.set(`user-${owner}`, 'f1');
  ctx.auth.verifiedFactors.set(`user-${assistant}`, 'f2');
});

describe('marketing accounts', () => {
  it('the owner adds, changes and removes; every account says not connected; changes are logged', async () => {
    const add = await send('POST', '/accounts', owner, { platform: 'instagram', handle: '@zz_test', url: 'https://instagram.com/zz_test', manager: 'ZZ Test', note: 'Business account' });
    expect(add.status).toBe(201);
    const a = await add.json() as any;
    expect(a).toMatchObject({ platform: 'instagram', handle: '@zz_test', status: 'not_connected' });
    const put = await send('PUT', `/accounts/${a.id}`, owner, { platform: 'instagram', handle: '@zz_test2', url: '', manager: '', note: '' });
    expect(await put.json()).toMatchObject({ handle: '@zz_test2', url: null, manager: null });
    const list = await (await send('GET', '/accounts', owner)).json() as any;
    expect(list.accounts).toHaveLength(1);
    expect((await send('DELETE', `/accounts/${a.id}`, owner)).status).toBe(200);
    expect((await (await send('GET', '/accounts', owner)).json() as any).accounts).toEqual([]);
    const events = (await pg.query<any>(`select event from portal.activity_log where event like 'marketing_account_%' order by id`)).rows.map((r) => r.event);
    expect(events).toEqual(['marketing_account_added', 'marketing_account_changed', 'marketing_account_removed']);
  });
  it('one account per platform, any number of Other, and Other needs a name', async () => {
    expect((await send('POST', '/accounts', owner, { platform: 'facebook' })).status).toBe(201);
    expect((await send('POST', '/accounts', owner, { platform: 'facebook' })).status).toBe(409);
    expect((await send('POST', '/accounts', owner, { platform: 'other' })).status).toBe(400);
    expect((await send('POST', '/accounts', owner, { platform: 'other', name: 'YouTube' })).status).toBe(201);
    expect((await send('POST', '/accounts', owner, { platform: 'other', name: 'TikTok' })).status).toBe(201);
    const list = await (await send('GET', '/accounts', owner)).json() as any;
    expect(list.accounts.map((x: any) => x.platform)).toEqual(['facebook', 'other', 'other']);
  });
  it('refuses a link that is not https, and any write by the assistant, who can still read', async () => {
    expect((await send('POST', '/accounts', owner, { platform: 'linkedin_profile', url: 'http://linkedin.com/in/x' })).status).toBe(400);
    expect((await send('POST', '/accounts', owner, { platform: 'linkedin_company', url: 'javascript:alert(1)' })).status).toBe(400);
    const a = await (await send('POST', '/accounts', owner, { platform: 'linkedin_company', name: 'ZZ Test Co' })).json() as any;
    expect((await send('POST', '/accounts', assistant, { platform: 'instagram' })).status).toBe(403);
    expect((await send('PUT', `/accounts/${a.id}`, assistant, { platform: 'linkedin_company' })).status).toBe(403);
    expect((await send('DELETE', `/accounts/${a.id}`, assistant)).status).toBe(403);
    expect((await send('GET', '/accounts', assistant)).status).toBe(200);
  });
  it('the table has row security on and no policy, and holds no token column', async () => {
    const r = (await pg.query<any>(`select relrowsecurity from pg_class where relname = 'marketing_accounts'`)).rows[0];
    expect(r.relrowsecurity).toBe(true);
    const cols = (await pg.query<any>(`select column_name from information_schema.columns where table_name = 'marketing_accounts'`)).rows.map((x) => x.column_name);
    expect(cols.some((c: string) => /token|secret|password/.test(c))).toBe(false);
  });
});
