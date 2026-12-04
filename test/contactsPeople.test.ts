import { beforeEach, describe, expect, it } from 'vitest';
import { freshDatabase } from './pgDb';
import type { PGlite } from '@electric-sql/pglite';

const OWNER_ID = '00000000-0000-4000-8000-000000000001';
let pg: PGlite;

async function call(fn: string, p: Record<string, unknown>) {
  const r = await pg.query(`select portal.${fn}($1::jsonb) as r`, [JSON.stringify({ adminId: OWNER_ID, ...p })]);
  return (r.rows[0] as any).r;
}
const lead = (over: Record<string, unknown> = {}) => ({
  organizationName: 'Harbor Youth Camp, Inc.', contactName: 'Dana', email: 'dana@harboryouth.example', ...over,
});

beforeEach(async () => {
  pg = await freshDatabase();
  await pg.query(`insert into portal.admins (id, email, role) values ($1, 'o@trts.example', 'owner')`, [OWNER_ID]);
});

describe('duplicate check on add', () => {
  it('creates normally when nothing matches', async () => {
    const r = await call('crm_create_lead', lead());
    expect(r.created).toBe(true);
  });

  it('warns and writes nothing on the same email', async () => {
    await call('crm_create_lead', lead());
    const r = await call('crm_create_lead', lead({ organizationName: 'Other', contactName: 'X' }));
    expect(r.created).toBe(false);
    expect(r.duplicates[0].reasons).toContain('email');
    expect(((await pg.query(`select count(*)::int n from portal.organizations`)).rows[0] as any).n).toBe(1);
  });

  it('matches the name ignoring Inc and LLC, and the work domain', async () => {
    await call('crm_create_lead', lead());
    const byName = await call('crm_create_lead', lead({ organizationName: 'harbor youth camp LLC', email: 'a@x.example' }));
    expect(byName.duplicates[0].reasons).toEqual(['name']);
    const byDomain = await call('crm_create_lead', lead({ organizationName: 'Different', email: 'sam@harboryouth.example' }));
    expect(byDomain.duplicates[0].reasons).toEqual(['domain']);
  });

  it('never treats a free mail domain as a match', async () => {
    await call('crm_create_lead', lead({ email: 'a@gmail.com', organizationName: 'One' }));
    const r = await call('crm_create_lead', lead({ email: 'b@gmail.com', organizationName: 'Two' }));
    expect(r.created).toBe(true);
  });

  it('Create anyway (force) adds the record', async () => {
    await call('crm_create_lead', lead());
    const r = await call('crm_create_lead', lead({ force: true }));
    expect(r.created).toBe(true);
  });
});

describe('leads that arrive by themselves', () => {
  it('attach on an exact email only; a name match is a label, not a merge', async () => {
    await call('crm_create_lead', lead());
    const same = (await pg.query(`select portal.crm_intake_lead($1::jsonb) as r`,
      [JSON.stringify({ email: 'DANA@harboryouth.example', name: 'Dana', organization: 'x' })])).rows[0] as any;
    expect(same.r.created).toBe(false);
    const other = (await pg.query(`select portal.crm_intake_lead($1::jsonb) as r`,
      [JSON.stringify({ email: 'pat@elsewhere.example', name: 'Pat', organization: 'Harbor Youth Camp' })])).rows[0] as any;
    expect(other.r.created).toBe(true);
    const row = (await pg.query(`select possible_duplicate_of from portal.organizations where id = $1`, [other.r.organizationId])).rows[0] as any;
    expect(row.possible_duplicate_of).not.toBeNull();
    expect(((await pg.query(`select count(*)::int n from portal.organizations`)).rows[0] as any).n).toBe(2);
    const list = (await call('crm_list_contacts', {})) as any[];
    expect(list.find((o) => o.organizationId === other.r.organizationId).possibleDuplicateOf).toBe(row.possible_duplicate_of);
    await call('crm_clear_possible_duplicate', { organizationId: other.r.organizationId });
    expect(((await pg.query(`select possible_duplicate_of from portal.organizations where id = $1`, [other.r.organizationId])).rows[0] as any).possible_duplicate_of).toBeNull();
  });
});

describe('people under the organization', () => {
  it('lists each person on the organization row with a portal-access flag', async () => {
    const r = await call('crm_create_lead', lead());
    await call('crm_add_contact', { organizationId: r.organizationId, name: 'Lee', email: 'lee@harboryouth.example' });
    await pg.query(`insert into portal.people (organization_id, email, display_name) values ($1, 'lee@harboryouth.example', 'Lee')`, [r.organizationId]);
    const row = ((await call('crm_list_contacts', {})) as any[])[0];
    expect(row.people.map((x: any) => x.name)).toEqual(['Dana', 'Lee']);
    expect(row.people.map((x: any) => x.portalAccess)).toEqual([false, true]);
    const rec = await call('crm_get_contact', { organizationId: r.organizationId });
    expect(rec.contacts.map((c: any) => c.portalAccess)).toEqual([false, true]);
  });
});

describe('edit the organization and stage sync', () => {
  it('edits name, source, tags and follow-up', async () => {
    const r = await call('crm_create_lead', lead());
    await call('crm_update_organization', { organizationId: r.organizationId, name: 'Harbor Camp', source: 'Referral', tags: ['A', 'B'], followUpOn: '2026-12-20' });
    const rec = await call('crm_get_contact', { organizationId: r.organizationId });
    expect(rec.organization).toMatchObject({ name: 'Harbor Camp', source: 'Referral', tags: ['A', 'B'] });
    expect(rec.deals[0].followUpOn).toBe('2026-12-20');
  });

  it('a stage change from Edit and from the pipeline move the same deal both ways', async () => {
    const r = await call('crm_create_lead', lead());
    await call('crm_update_organization', { organizationId: r.organizationId, stage: 'contacted' });
    expect(((await call('crm_get_contact', { organizationId: r.organizationId })).deals[0]).stage).toBe('contacted');
    await call('crm_move_stage', { dealId: r.dealId, stage: 'in_conversation' });
    expect(((await call('crm_list_contacts', {})) as any[])[0].stage).toBe('in_conversation');
    const board = JSON.stringify(await call('crm_board', {}));
    expect(board).toContain(r.dealId);
    await call('crm_update_organization', { organizationId: r.organizationId, stage: 'lost' }).then(
      () => { throw new Error('should need a reason'); }, () => undefined);
  });

  it('is owner only', async () => {
    const r = await call('crm_create_lead', lead());
    await expect(call('crm_update_organization', { adminId: '00000000-0000-4000-8000-0000000000ff', organizationId: r.organizationId, name: 'X' })).rejects.toThrow();
  });
});
