import { readdirSync, readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { beforeAll, describe, expect, it } from 'vitest';
import { freshDatabase } from './pgDb';

// Phase 8 guard rails over EVERY table added from migration 0043 onward (the client actions, deliverables,
// approvals, invoices, requirements, notifications, weekly updates and automations tables). These are
// structural checks on the real schema: they fail the moment a new table forgets row level security, or a
// history table loses its guard. Behaviour (two clients, owner versus assistant) is tested per feature in
// the feature's own test file; this file makes sure nothing new slips in without that closed door.
const dir = new URL('../supabase/migrations/', import.meta.url).pathname;
const newTables = [
  ...new Set(
    readdirSync(dir)
      .filter((f) => f.endsWith('.sql') && Number(f.slice(0, 4)) >= 43)
      .flatMap((f) => [...readFileSync(dir + f, 'utf8').matchAll(/create table (?:if not exists )?portal\.(\w+)/gi)].map((m) => m[1]!)),
  ),
].sort();

// Tables whose rows are history: no update, no delete (only the "delete a client" purge may remove them).
const APPEND_ONLY = [
  'round_views', 'round_comments', 'decisions', 'project_comments', 'requirement_attachments',
  'requirement_comments', 'requirement_decisions', 'weekly_updates', 'automation_events', 'automation_log',
];

let pg: PGlite;
beforeAll(async () => {
  pg = (await freshDatabase()) as unknown as PGlite;
}, 120000);
const q = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => (await pg.query<T>(sql, params)).rows;

describe('every table added since migration 0043', () => {
  it('finds a sensible list of tables (so the guard cannot pass by finding nothing)', () => {
    expect(newTables.length).toBeGreaterThanOrEqual(20);
    for (const t of ['deliverables', 'invoices', 'requirements', 'notifications', 'reminders_sent', 'automation_rules', 'automation_queue']) {
      expect(newTables).toContain(t);
    }
  });

  it('has row level security on, and no policy (only the API service role reaches data)', async () => {
    const rls = await q<{ relname: string; relrowsecurity: boolean }>(
      `select c.relname, c.relrowsecurity from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'portal' and c.relname = any($1)`,
      [newTables],
    );
    // A table renamed or dropped by a later migration is not in the live schema; every live one must be guarded.
    expect(rls.length).toBeGreaterThan(0);
    for (const r of rls) expect(`${r.relname}: ${r.relrowsecurity}`).toBe(`${r.relname}: true`);
    expect(await q(`select tablename from pg_policies where schemaname = 'portal'`)).toEqual([]);
  });

  it('keeps the history tables append-only: a guard trigger on update and delete', async () => {
    for (const t of APPEND_ONLY) {
      const trg = await q<{ tgtype: number; fn: string }>(
        `select t.tgtype, p.proname as fn from pg_trigger t join pg_class c on c.oid = t.tgrelid join pg_namespace n on n.oid = c.relnamespace
          join pg_proc p on p.oid = t.tgfoid where n.nspname = 'portal' and c.relname = $1 and not t.tgisinternal and p.proname = 'refuse_change'`,
        [t],
      );
      expect(`${t}: ${trg.length}`).toBe(`${t}: 1`);
      // tgtype bits: 1 row, 2 before, 8 delete, 16 update
      expect(trg[0]!.tgtype & 1).toBe(1);
      expect(trg[0]!.tgtype & 2).toBe(2);
      expect(trg[0]!.tgtype & 8).toBe(8);
      expect(trg[0]!.tgtype & 16).toBe(16);
    }
  });

  it('really refuses an update and a delete on a history row (automation log, as a live example)', async () => {
    const org = (await q<{ id: string }>(`insert into portal.organizations (name) values ('Guard Test Org') returning id`))[0]!.id;
    const row = (await q<{ id: string }>(
      `insert into portal.automation_log (rule_name, organization_id, organization_name, trigger, action, result) values ('t', $1, 'Guard Test Org', 'call_booked', 'send_email', 'sent') returning id`,
      [org],
    ))[0]!;
    await expect(pg.query(`update portal.automation_log set result = 'failed' where id = $1`, [row.id])).rejects.toThrow();
    await expect(pg.query(`delete from portal.automation_log where id = $1`, [row.id])).rejects.toThrow();
    expect((await q(`select result from portal.automation_log where id = $1`, [row.id]))[0]).toEqual({ result: 'sent' });
  });

  it('lets no function in the portal schema be run by everyone (grants are service role only)', async () => {
    const open = await q<{ proname: string }>(
      `select p.proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'portal' and (p.proacl is null or exists (select 1 from aclexplode(p.proacl) a where a.grantee = 0 and a.privilege_type = 'EXECUTE'))`,
    );
    expect(open.map((r) => r.proname)).toEqual([]);
  });
});
