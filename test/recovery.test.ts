import { beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { FakeMailer, setup } from './helpers';
import { freshDatabase, PgDb } from './pgDb';

const owner = 'owner@trts.example';
const ADMIN_ID = '00000000-0000-4000-8000-000000000001';
const at = (aal: string) => ({ Cookie: `trts_session=tok:user-${owner}:${aal}` });

let pg: PGlite;
let ctx: ReturnType<typeof setup>;
let mailer: FakeMailer;

beforeEach(async () => {
  pg = await freshDatabase();
  await pg.query(`insert into portal.admins (id, email) values ($1, $2)`, [ADMIN_ID, owner]);
  mailer = new FakeMailer();
  ctx = setup({ db: new PgDb(pg), mailer });
  ctx.directory.admins.push({ id: ADMIN_ID, authUserId: `user-${owner}`, email: owner });
  ctx.auth.verifiedFactors.set(`user-${owner}`, 'factor-1');
});

const make = async () =>
  ((await (await ctx.post('/api/admin/security/recovery-codes', {}, at('aal2'))).json()) as { codes: string[] }).codes;
const status = async () => (await (await ctx.call('/api/admin/security/recovery-codes', { headers: at('aal2') })).json()) as { remaining: number };

describe('recovery codes', () => {
  it('needs the full gate to make or see codes', async () => {
    expect((await ctx.post('/api/admin/security/recovery-codes', {}, at('aal1'))).status).toBe(403);
    expect((await ctx.call('/api/admin/security/recovery-codes', { headers: at('aal1') })).status).toBe(403);
  });

  it('shows 8 codes once, stores only hashes, and a new set voids the old one', async () => {
    const first = await make();
    expect(first).toHaveLength(8);
    expect(first[0]).toMatch(/^[A-Z2-9]{5}-[A-Z2-9]{5}$/);
    expect(await status()).toMatchObject({ remaining: 8 });
    const stored = await pg.query<{ code_hash: string }>('select code_hash from portal.admin_recovery_codes');
    for (const code of first) expect(stored.rows.some((r) => r.code_hash.includes(code.replace('-', '')))).toBe(false);
    const second = await make();
    expect(await status()).toMatchObject({ remaining: 8 });
    const res = await ctx.post('/api/admin/recovery/use', { code: first[0] }, at('aal1'));
    expect(res.status).toBe(401);
    expect((await ctx.post('/api/admin/recovery/use', { code: second[0] }, at('aal1'))).status).toBe(200);
  });

  it('a correct code (any case, with or without dash) removes authenticators, signs out, voids the set and sends a notice', async () => {
    const codes = await make();
    const typed = codes[2]!.toLowerCase().replace('-', ' ');
    const res = await ctx.post('/api/admin/recovery/use', { code: typed }, at('aal1'));
    expect(res.status).toBe(200);
    expect(ctx.auth.removedAll).toEqual([`user-${owner}`]);
    expect(ctx.auth.signedOut).toContain(`user-${owner}`);
    expect(mailer.recoveryNotices).toEqual([{ to: owner, idempotencyKey: expect.any(String) }]);
    expect(await status()).toMatchObject({ remaining: 0 });
    expect((await ctx.post('/api/admin/recovery/use', { code: codes[3] }, at('aal1'))).status).toBe(401);
  });

  it('locks after five wrong tries, even for a correct code', async () => {
    const codes = await make();
    for (let i = 0; i < 5; i++) expect((await ctx.post('/api/admin/recovery/use', { code: 'AAAAA-AAAAA' }, at('aal1'))).status).toBe(401);
    const locked = await ctx.post('/api/admin/recovery/use', { code: codes[0] }, at('aal1'));
    expect(locked.status).toBe(429);
    expect(ctx.auth.removedAll).toEqual([]);
  });

  it('refuses malformed input and clients', async () => {
    expect((await ctx.post('/api/admin/recovery/use', { code: 'short' }, at('aal1'))).status).toBe(400);
    ctx.directory.people.push({ id: 'p1', organizationId: 'o1', authUserId: 'user-c@x.test', email: 'c@x.test', displayName: 'C' } as never);
    expect((await ctx.post('/api/admin/recovery/use', { code: 'AAAAA-AAAAA' }, { Cookie: 'trts_session=tok:user-c@x.test:aal1' })).status).toBe(403);
  });

  it('does not touch the sign-in log', async () => {
    const codes = await make();
    await ctx.post('/api/admin/recovery/use', { code: codes[0] }, at('aal1'));
    expect(ctx.directory.logs).toEqual([]);
  });
});
