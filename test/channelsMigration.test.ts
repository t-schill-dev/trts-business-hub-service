import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { describe, expect, it } from 'vitest';
import { MIGRATIONS } from './pgDb';

const sql = (name: string) => readFileSync(new URL(`../supabase/migrations/${name}`, import.meta.url), 'utf8');

describe('0025 team channels: existing data', () => {
  it('moves the team chat into General and keeps read marks and comments on contacts', async () => {
    const pg = new PGlite();
    for (const m of MIGRATIONS.filter((m) => m < '0025')) await pg.exec(sql(m));
    const admin = ((await pg.query(`insert into portal.admins (email, role) values ('o@trts.example', 'owner') returning id`)).rows[0] as any).id;
    const org = ((await pg.query(`insert into portal.organizations (name, lifecycle) values ('Lead Co', 'lead') returning id`)).rows[0] as any).id;
    await pg.query(`insert into portal.team_messages (organization_id, author_admin_id, body) values (null, $1, 'old chat 1'), (null, $1, 'old chat 2'), ($2, $1, 'comment on lead')`, [admin, org]);
    await pg.query(`insert into portal.team_reads (admin_id, scope, last_read_at) values ($1, 'team', now())`, [admin]);

    await pg.exec(sql('0025_team_channels.sql'));

    const general = (await pg.query(`select id, name from portal.team_channels where is_general`)).rows as any[];
    expect(general).toHaveLength(1);
    expect(general[0].name).toBe('General');
    const rows = (await pg.query(`select body, organization_id is not null as comment, channel_id from portal.team_messages order by body`)).rows as any[];
    expect(rows.filter((r) => !r.comment).every((r) => r.channel_id === general[0].id)).toBe(true);
    expect(rows.find((r) => r.comment).channel_id).toBeNull();
    expect(rows.map((r) => r.body)).toEqual(['comment on lead', 'old chat 1', 'old chat 2']);
    // General keeps the old read key, so nothing flips back to unread.
    expect((await pg.query(`select scope from portal.team_reads`)).rows).toEqual([{ scope: 'team' }]);
    expect((await pg.query(`select relrowsecurity from pg_class where relname = 'team_channels'`)).rows).toEqual([{ relrowsecurity: true }]);
  });
});
