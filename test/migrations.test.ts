import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { beforeAll, describe, expect, it } from 'vitest';

const sql = (name: string) =>
  readFileSync(new URL(`../supabase/migrations/${name}`, import.meta.url), 'utf8');

let db: PGlite;

beforeAll(async () => {
  db = new PGlite();
  await db.exec(sql('0001_foundation.sql'));
  await db.exec(sql('0002_grants.sql'));
  await db.exec(sql('0003_admin_console.sql'));
  await db.exec(sql('0004_lock_public_helper.sql')); // no helper here: must be a no-op
});

async function org(limit: number) {
  const r = await db.query<{ id: string }>(
    `insert into portal.organizations (name, people_limit) values ('Test Org', $1) returning id`,
    [limit],
  );
  return r.rows[0]!.id;
}
const person = (orgId: string, email: string, active = true) =>
  db.query(`insert into portal.people (organization_id, email, active) values ($1, $2, $3)`, [
    orgId,
    email,
    active,
  ]);

describe('people limit (R3)', () => {
  it('allows people up to the limit and refuses one more', async () => {
    const o = await org(2);
    await person(o, 'one@a.test');
    await person(o, 'two@a.test');
    await expect(person(o, 'three@a.test')).rejects.toThrow(/people limit reached/);
  });

  it('frees a seat when someone is removed, and refuses reactivation over the limit', async () => {
    const o = await org(1);
    await person(o, 'keep@b.test');
    await db.query(`update portal.people set active = false where email = 'keep@b.test'`);
    await person(o, 'new@b.test');
    await expect(
      db.query(`update portal.people set active = true where email = 'keep@b.test'`),
    ).rejects.toThrow(/people limit reached/);
  });

  it('does not count removed people when adding', async () => {
    const o = await org(1);
    await person(o, 'gone@c.test', false);
    await person(o, 'here@c.test');
  });

  it('refuses lowering the limit below the active people', async () => {
    const o = await org(3);
    await person(o, 'a@d.test');
    await person(o, 'b@d.test');
    await expect(
      db.query(`update portal.organizations set people_limit = 1 where id = $1`, [o]),
    ).rejects.toThrow(/below the 2 active people/);
    await db.query(`update portal.organizations set people_limit = 2 where id = $1`, [o]);
  });

  it('keeps each organization separate', async () => {
    const o1 = await org(1);
    const o2 = await org(1);
    await person(o1, 'x@e.test');
    await person(o2, 'y@e.test');
  });
});

describe('identity rules', () => {
  it('one email belongs to one client', async () => {
    const o1 = await org(3);
    const o2 = await org(3);
    await person(o1, 'shared@f.test');
    await expect(person(o2, 'shared@f.test')).rejects.toThrow();
  });

  it('emails are stored lowercase', async () => {
    const o = await org(3);
    await expect(person(o, 'Mixed@G.test')).rejects.toThrow();
  });

  it('a sign-in log row must name a person or an admin', async () => {
    await expect(
      db.query(`insert into portal.sign_in_log (event) values ('signed_in')`),
    ).rejects.toThrow();
  });

  it('row-level security is on for every portal table', async () => {
    const r = await db.query<{ relname: string; relrowsecurity: boolean }>(
      `select c.relname, c.relrowsecurity from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'portal' and c.relkind = 'r'`,
    );
    expect(r.rows.length).toBeGreaterThanOrEqual(4);
    for (const row of r.rows) expect(row.relrowsecurity, row.relname).toBe(true);
  });
});

describe('admin console tables (0003)', () => {
  it('the activity and sign-in logs cannot be changed or deleted', async () => {
    await db.query(`insert into portal.activity_log (event) values ('test_event')`);
    await expect(db.query(`update portal.activity_log set event = 'x'`)).rejects.toThrow(/append_only/);
    await expect(db.query(`delete from portal.activity_log`)).rejects.toThrow(/append_only/);
    const a = await db.query<{ id: string }>(`insert into portal.admins (email) values ('log@i.test') returning id`);
    await db.query(`insert into portal.sign_in_log (admin_id, event) values ($1, 'signed_in')`, [a.rows[0]!.id]);
    await expect(db.query(`delete from portal.sign_in_log`)).rejects.toThrow(/append_only/);
  });

  it('a project approver must belong to the same organization', async () => {
    const o1 = await org(3);
    const o2 = await org(3);
    const p2 = await db.query<{ id: string }>(
      `insert into portal.people (organization_id, email) values ($1, 'outsider@h.test') returning id`,
      [o2],
    );
    await expect(
      db.query(`insert into portal.projects (organization_id, name, approver_person_id) values ($1, 'P', $2)`, [
        o1,
        p2.rows[0]!.id,
      ]),
    ).rejects.toThrow();
  });

  it('only the service role may run the portal functions', async () => {
    await db.exec(`create role someone_else`);
    const r = await db.query<{ fn: string; allowed: boolean }>(
      `select p.proname as fn, has_function_privilege('someone_else', p.oid, 'execute') as allowed
         from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'portal'`,
    );
    expect(r.rows.length).toBeGreaterThan(10);
    for (const row of r.rows) expect(row.allowed, row.fn).toBe(false);
  });
});

describe('public helper lock (0004)', () => {
  it('stops anon and signed-in roles running rls_auto_enable()', async () => {
    const pg = new PGlite();
    await pg.exec(`
      create role anon; create role authenticated;
      create function public.rls_auto_enable() returns void language sql security definer as 'select';
      grant execute on function public.rls_auto_enable() to anon, authenticated;
    `);
    await pg.exec(sql('0004_lock_public_helper.sql'));
    const r = await pg.query<{ anon: boolean; authed: boolean }>(`
      select has_function_privilege('anon', 'public.rls_auto_enable()', 'execute') as anon,
             has_function_privilege('authenticated', 'public.rls_auto_enable()', 'execute') as authed`);
    expect(r.rows[0]).toEqual({ anon: false, authed: false });
    await pg.close();
  });
});
