import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { freshDatabase } from './pgDb';

const pg = await freshDatabase();
const owner = '00000000-0000-4000-8000-0000000000a1';
const keep = '00000000-0000-4000-8000-0000000000b1';
const merge = '00000000-0000-4000-8000-0000000000b2';
const q = async (sql: string, params: unknown[] = []) => (await pg.query(sql, params)).rows as any[];
const call = (fn: string, body: object) => q(`select portal.${fn}($1::jsonb) as r`, [JSON.stringify(body)]).then((r) => r[0].r);

beforeAll(async () => {
  await pg.exec(`
    insert into portal.admins (id, email, role, active) values ('${owner}', 'owner@x.example', 'owner', true);
    insert into portal.organizations (id, name, lifecycle) values
      ('${keep}', 'Pine Camp Inc', 'lead'), ('${merge}', 'Pine Camp', 'lead');
    insert into portal.crm_contacts (organization_id, name, email, is_main) values
      ('${keep}', 'Sam Cole', 'sam@pine.example', true),
      ('${merge}', 'Dana Reyes', 'dana@pine.example', true);
    insert into portal.crm_deals (organization_id, title, stage) values ('${merge}', 'Pine course', 'to_contact');
  `);
});
afterAll(async () => pg.close?.());

describe('contacts dedupe and merge', () => {
  it('normalises company names', async () => {
    const r = await q(`select portal.norm_org_name('Pine Camp, Inc.') a, portal.norm_org_name('Pine Camp') b`);
    expect(r[0].a).toBe(r[0].b);
  });

  it('finds a duplicate by company name and by work email domain, never by free mail', async () => {
    const hits = await call('crm_find_duplicates', { name: 'Pine Camp', emails: ['new@pine.example'] });
    const ids = hits.map((h: any) => h.organizationId).sort();
    expect(ids).toEqual([keep, merge].sort());
    const reasons = hits.find((h: any) => h.organizationId === merge).reasons;
    expect(reasons).toContain('same_name');
    expect(reasons).toContain('same_domain');
    const free = await call('crm_find_duplicates', { name: 'Someone Else', emails: ['x@gmail.com'] });
    expect(free).toEqual([]);
  });

  it('edits the organization name, source and origin', async () => {
    await call('crm_update_organization', { adminId: owner, organizationId: keep, name: 'Pine Camp', source: 'Event', origin: 'outbound' });
    const r = await q(`select name, source, origin from portal.organizations where id = '${keep}'`);
    expect(r[0]).toEqual({ name: 'Pine Camp', source: 'Event', origin: 'outbound' });
  });

  it('merges one record into another and keeps everything', async () => {
    const res = await call('crm_merge_organizations', { adminId: owner, keepId: keep, mergeId: merge });
    expect(res).toEqual({ ok: true, organizationId: keep });
    expect((await q(`select count(*)::int n from portal.organizations where id = '${merge}'`))[0].n).toBe(0);
    const people = await q(`select name, is_main from portal.crm_contacts where organization_id = '${keep}' order by name`);
    expect(people).toEqual([{ name: 'Dana Reyes', is_main: false }, { name: 'Sam Cole', is_main: true }]);
    expect((await q(`select count(*)::int n from portal.crm_deals where organization_id = '${keep}'`))[0].n).toBe(1);
    const events = await q(`select event from portal.activity_log where organization_id = '${keep}' and event = 'organization_merged'`);
    expect(events.length).toBe(1);
  });

  it('refuses a merge with a non-owner, the same record, or a record with portal access', async () => {
    await expect(call('crm_merge_organizations', { adminId: '00000000-0000-4000-8000-0000000000ff', keepId: keep, mergeId: merge })).rejects.toThrow();
    await expect(call('crm_merge_organizations', { adminId: owner, keepId: keep, mergeId: keep })).rejects.toThrow(/same_organization/);
    const portalOrg = '00000000-0000-4000-8000-0000000000c1';
    await pg.exec(`insert into portal.organizations (id, name, lifecycle) values ('${portalOrg}', 'Portal Co', 'client');
      insert into portal.people (organization_id, email, display_name) values ('${portalOrg}', 'p@portal.example', 'P');`);
    await expect(call('crm_merge_organizations', { adminId: owner, keepId: keep, mergeId: portalOrg })).rejects.toThrow(/has_portal_access/);
  });
});
