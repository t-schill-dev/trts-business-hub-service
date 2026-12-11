import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { describe, expect, it } from 'vitest';
import { MIGRATIONS } from './pgDb';

const sql = (name: string) => readFileSync(new URL(`../supabase/migrations/${name}`, import.meta.url), 'utf8');

describe('0020 simple lifecycle: existing data', () => {
  it('moves Partner / referral deals to Nurture with a Partner tag and marks website and Cal.com leads inbound', async () => {
    const pg = new PGlite();
    for (const m of MIGRATIONS.filter((m) => m < '0020')) await pg.exec(sql(m));
    const org = async (name: string, source: string | null) =>
      ((await pg.query(`insert into portal.organizations (name, lifecycle, source) values ($1, 'lead', $2) returning id`, [name, source])).rows[0] as any).id;
    const partner = await org('Referral partner', 'LinkedIn');
    const web = await org('Web lead', 'website_form');
    const cal = await org('Cal lead', 'Cal.com (website)');
    const manual = await org('Manual lead', 'Event');
    await pg.query(`insert into portal.crm_deals (organization_id, title, stage) values ($1, 'P', 'partner_referral'), ($2, 'W', 'to_contact'), ($3, 'C', 'meeting_scheduled'), ($4, 'M', 'contacted')`, [partner, web, cal, manual]);
    await pg.query(`insert into portal.crm_timeline (organization_id, kind, title) values ($1, 'lead_created', 'Lead created from a Cal.com booking'), ($2, 'lead_created', 'Lead created')`, [cal, manual]);

    await pg.exec(sql('0020_simple_lifecycle.sql'));

    const rows = (await pg.query(
      `select o.name, o.origin, o.tags, d.stage from portal.organizations o join portal.crm_deals d on d.organization_id = o.id order by o.name`,
    )).rows;
    expect(rows).toEqual([
      { name: 'Cal lead', origin: 'inbound', tags: [], stage: 'meeting_scheduled' },
      { name: 'Manual lead', origin: null, tags: [], stage: 'contacted' },
      { name: 'Referral partner', origin: null, tags: ['Partner'], stage: 'nurture' },
      { name: 'Web lead', origin: 'inbound', tags: [], stage: 'to_contact' },
    ]);
    const hist = (await pg.query(`select from_stage, to_stage from portal.crm_deal_stage_history`)).rows;
    expect(hist).toEqual([{ from_stage: 'partner_referral', to_stage: 'nurture' }]);
    const label = (await pg.query(`select portal.crm_stage_label('meeting_scheduled') as a, portal.crm_stage_label('in_conversation') as b, portal.crm_stage_label('to_contact') as c`)).rows[0];
    expect(label).toEqual({ a: 'Call booked', b: 'Qualified', c: 'New' });
  });
});
