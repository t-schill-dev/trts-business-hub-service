import { beforeEach, describe, expect, it } from 'vitest';
import { setup } from './helpers';
import { freshDatabase, PgDb } from './pgDb';
import type { PGlite } from '@electric-sql/pglite';

const SECRET = 'test-webhook-secret-123';
const owner = 'owner@trts.example';
const ADMIN_ID = '00000000-0000-4000-8000-000000000001';
const admin = { Cookie: `trts_session=tok:user-${owner}:aal2` };
const hook = { 'X-Documenso-Secret': SECRET, 'Content-Type': 'application/json' };

let pg: PGlite;
let ctx: ReturnType<typeof setup>;

beforeEach(async () => {
  pg = await freshDatabase();
  await pg.query(`insert into portal.admins (id, email) values ($1, $2)`, [ADMIN_ID, owner]);
  ctx = setup({ db: new PgDb(pg), env: { DOCUMENSO_WEBHOOK_SECRET: SECRET } });
  ctx.directory.admins.push({ id: ADMIN_ID, authUserId: `user-${owner}`, email: owner });
  ctx.auth.verifiedFactors.set(`user-${owner}`, 'factor-1');
});

const completed = (docId: number, createdAt = '2026-11-10T14:00:00Z') =>
  JSON.stringify({
    event: 'DOCUMENT_COMPLETED',
    createdAt,
    payload: { id: docId, title: 'Services Agreement', recipients: [{ name: 'Dana Reyes', email: 'dana@harbor.example' }] },
  });

describe('Documenso webhook', () => {
  it('refuses a missing or wrong secret and stores nothing', async () => {
    const none = await ctx.post('/api/webhooks/documenso', JSON.parse(completed(1)), { 'Content-Type': 'application/json' });
    expect(none.status).toBe(401);
    const wrong = await ctx.call('/api/webhooks/documenso', { method: 'POST', headers: { ...hook, 'X-Documenso-Secret': 'nope' }, body: completed(1) });
    expect(wrong.status).toBe(401);
    const rows = await pg.query(`select count(*)::int as n from portal.documenso_events`);
    expect(rows.rows[0]).toEqual({ n: 0 });
  });

  it('answers 503 when the secret is not configured', async () => {
    const off = setup({ db: new PgDb(pg), env: { DOCUMENSO_WEBHOOK_SECRET: undefined } });
    const res = await off.call('/api/webhooks/documenso', { method: 'POST', headers: hook, body: completed(1) });
    expect(res.status).toBe(503);
  });

  it('stores a completed document once, even when Documenso redelivers it', async () => {
    const body = completed(42);
    const first = await ctx.call('/api/webhooks/documenso', { method: 'POST', headers: hook, body });
    const again = await ctx.call('/api/webhooks/documenso', { method: 'POST', headers: hook, body });
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ ok: true, stored: true });
    expect(await again.json()).toEqual({ ok: true, stored: false });
    const n = await pg.query(`select count(*)::int as n from portal.documenso_events`);
    expect(n.rows[0]).toEqual({ n: 1 });
  });

  it('ignores events it does not count and keeps no names or emails', async () => {
    const other = await ctx.call('/api/webhooks/documenso', {
      method: 'POST', headers: hook, body: JSON.stringify({ event: 'DOCUMENT_OPENED', payload: { id: 7 } }),
    });
    expect(await other.json()).toEqual({ ok: true, stored: false });
    await ctx.call('/api/webhooks/documenso', { method: 'POST', headers: hook, body: completed(8) });
    const row = await pg.query(`select * from portal.documenso_events`);
    expect(row.rows).toHaveLength(1);
    expect(JSON.stringify(row.rows[0])).not.toMatch(/dana|harbor|Services Agreement/i);
  });

  it('refuses malformed JSON', async () => {
    const res = await ctx.call('/api/webhooks/documenso', { method: 'POST', headers: hook, body: '{not json' });
    expect(res.status).toBe(400);
  });

  it('counts completed documents this month and last month for the admin console', async () => {
    // clock is 2026-11-12 (US Eastern November); three completions in November, one in October.
    await ctx.call('/api/webhooks/documenso', { method: 'POST', headers: hook, body: completed(1, '2026-11-02T15:00:00Z') });
    await ctx.call('/api/webhooks/documenso', { method: 'POST', headers: hook, body: completed(2, '2026-11-05T15:00:00Z') });
    await ctx.call('/api/webhooks/documenso', { method: 'POST', headers: hook, body: completed(3, '2026-11-09T15:00:00Z') });
    await ctx.call('/api/webhooks/documenso', { method: 'POST', headers: hook, body: completed(4, '2026-10-20T15:00:00Z') });
    const res = await ctx.call('/api/admin/documenso/counts', { headers: admin });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ thisMonth: 3, lastMonth: 1, allTime: 4 });
  });

  it('keeps the counts behind the admin sign-in with the authenticator step', async () => {
    const res = await ctx.call('/api/admin/documenso/counts', { headers: { Cookie: `trts_session=tok:user-${owner}:aal1` } });
    expect(res.status).toBe(403);
  });
});
