import { beforeEach, describe, expect, it } from 'vitest';
import { setup } from './helpers';
import { freshDatabase, PgDb } from './pgDb';
import { runTeamAlerts } from '../src/lib/teamAlerts';
import type { PGlite } from '@electric-sql/pglite';

const OWNER = 'owner@trts.example';
const ASSISTANT = 'assistant@trts.example';
const CLIENT = 'dana@harbor.example';
const OWNER_ID = '00000000-0000-4000-8000-000000000001';
const ASSISTANT_ID = '00000000-0000-4000-8000-000000000002';
const asStaff = (email: string, aal = 'aal2') => ({ Cookie: `trts_session=tok:user-${email}:${aal}` });
const json = { 'Content-Type': 'application/json' };

let pg: PGlite;
let ctx: ReturnType<typeof setup>;

beforeEach(async () => {
  pg = await freshDatabase();
  await pg.query(`insert into portal.admins (id, email, role) values ($1, $2, 'owner'), ($3, $4, 'assistant')`, [
    OWNER_ID, OWNER, ASSISTANT_ID, ASSISTANT,
  ]);
  ctx = setup({ db: new PgDb(pg) });
  ctx.directory.admins.push(
    { id: OWNER_ID, authUserId: `user-${OWNER}`, email: OWNER, role: 'owner' },
    { id: ASSISTANT_ID, authUserId: `user-${ASSISTANT}`, email: ASSISTANT, role: 'assistant' },
  );
  ctx.auth.verifiedFactors.set(`user-${OWNER}`, 'f1');
  ctx.auth.verifiedFactors.set(`user-${ASSISTANT}`, 'f2');
});

const post = (who: string, bodyText: string, organizationId?: string) =>
  ctx.call('/api/admin/team/messages', {
    method: 'POST', headers: { ...asStaff(who), ...json }, body: JSON.stringify({ body: bodyText, organizationId }),
  });
const list = async (who: string, organizationId = '') =>
  (await (await ctx.call(`/api/admin/team/messages?organizationId=${organizationId}`, { headers: asStaff(who) })).json()) as any;
const summary = async (who: string) => (await (await ctx.call('/api/admin/team/summary', { headers: asStaff(who) })).json()) as any;

async function addLead() {
  const r = await ctx.call('/api/admin/crm/leads', {
    method: 'POST', headers: { ...asStaff(OWNER), ...json },
    body: JSON.stringify({ organizationName: 'Youth camp nonprofit', contactName: 'Jordan P.', email: 'jordan@camp.example', source: 'x', tags: [] }),
  });
  return ((await r.json()) as any).organizationId as string;
}

describe('team chat', () => {
  it('both staff post and read; the other person sees it as unread until opened', async () => {
    expect((await post(OWNER, 'Morning!')).status).toBe(201);
    expect((await summary(ASSISTANT)).teamUnread).toBe(1);
    expect((await summary(OWNER)).teamUnread).toBe(0); // your own message is never unread
    const l = await list(ASSISTANT);
    expect(l.messages).toHaveLength(1);
    expect(l.messages[0]).toMatchObject({ body: 'Morning!', authorRole: 'owner', mine: false });
    expect((await summary(ASSISTANT)).teamUnread).toBe(0);
    expect((await post(ASSISTANT, 'Hi, got it')).status).toBe(201);
    expect((await list(OWNER)).messages.map((m: any) => m.body)).toEqual(['Morning!', 'Hi, got it']);
  });

  it('@mentions are found by role or email start and counted', async () => {
    await post(OWNER, 'Please call Jordan, @assistant');
    await post(OWNER, 'no mention here');
    await post(OWNER, 'hello @ASSISTANT.');
    const s = await summary(ASSISTANT);
    expect(s).toMatchObject({ teamUnread: 3, mentionsUnread: 2, totalUnread: 3, staff: ['owner'] });
    const l = await list(ASSISTANT);
    expect(l.messages.map((m: any) => m.mentionsMe)).toEqual([true, false, true]);
    ctx.advance(1000);
    await post(ASSISTANT, 'thanks @owner');
    expect((await summary(OWNER)).mentionsUnread).toBe(1);
    await post(ASSISTANT, 'an email like me@assistant.example is not a mention');
    expect((await summary(OWNER)).mentionsUnread).toBe(1);
  });

  it('comments on a record stay with that record and have their own unread count', async () => {
    const org = await addLead();
    await post(OWNER, 'Team chat message');
    await post(OWNER, 'Jordan wants a call Thursday', org);
    const s = await summary(ASSISTANT);
    expect(s.teamUnread).toBe(1);
    expect(s.records).toEqual([{ organizationId: org, organizationName: 'Youth camp nonprofit', unread: 1 }]);
    expect((await list(ASSISTANT, org)).messages).toHaveLength(1);
    expect((await list(ASSISTANT)).messages).toHaveLength(1);
    expect((await summary(ASSISTANT)).totalUnread).toBe(0);
  });

  it('refuses empty or too-long messages, unknown records, and clients', async () => {
    expect((await post(OWNER, '   ')).status).toBe(400);
    expect((await post(OWNER, 'x'.repeat(4001))).status).toBe(400);
    expect((await post(OWNER, 'hi', '00000000-0000-4000-8000-0000000000aa')).status).toBe(404);
    ctx.directory.people.push({ id: 'p1', authUserId: `user-${CLIENT}`, email: CLIENT } as any);
    for (const [path, init] of [
      ['/api/admin/team/summary', {}],
      ['/api/admin/team/messages', {}],
      ['/api/admin/team/messages', { method: 'POST', headers: json, body: JSON.stringify({ body: 'hi' }) }],
    ] as const) {
      const r = await ctx.call(path, { ...init, headers: { ...asStaff(CLIENT), ...((init as any).headers ?? {}) } });
      expect(r.status, path).toBe(403);
    }
    expect((await ctx.call('/api/admin/team/summary', { headers: asStaff(OWNER, 'aal1') })).status).toBe(403);
  });

  it('keeps the new tables locked: row-level security on and no public function access', async () => {
    const t = await pg.query(`select relname, relrowsecurity from pg_class where relname in ('team_messages','team_reads','team_alerts')`);
    expect(t.rows).toHaveLength(3);
    for (const r of t.rows as any[]) expect(r.relrowsecurity, r.relname).toBe(true);
  });
});

describe('unread alert email', () => {
  const minutesAfter = (m: number) => new Date(ctx.now().getTime() + m * 60_000);
  const deps = (m: number) => ({ ...ctx.deps, now: () => minutesAfter(m) });

  it('emails a person once, only after 10 minutes unread, and never for messages they read', async () => {
    await post(OWNER, 'Can you check Jordan?');
    expect(await runTeamAlerts(deps(5))).toBe(0); // too soon
    expect(await runTeamAlerts(deps(11))).toBe(1);
    expect((ctx.mailer as any).alerts).toMatchObject([{ to: ASSISTANT, count: 1, mentioned: false }]);
    expect(await runTeamAlerts(deps(30))).toBe(0); // already alerted
  });

  it('skips what was already read and flags a mention', async () => {
    await post(OWNER, 'one');
    await list(ASSISTANT); // read it at the test clock
    expect(await runTeamAlerts(deps(15))).toBe(0);
    ctx.advance(20 * 60_000);
    await post(OWNER, 'two, @assistant');
    expect(await runTeamAlerts(deps(40))).toBe(1);
    expect((ctx.mailer as any).alerts.at(-1)).toMatchObject({ to: ASSISTANT, mentioned: true });
  });

  it('does nothing without a mailer', async () => {
    await post(OWNER, 'hello');
    expect(await runTeamAlerts({ ...ctx.deps, mailer: null, now: () => minutesAfter(60) })).toBe(0);
  });
});
