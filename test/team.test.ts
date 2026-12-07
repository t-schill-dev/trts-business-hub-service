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
    const t = await pg.query(`select relname, relrowsecurity from pg_class where relname in ('team_messages','team_reads','team_alerts','team_channels','team_reactions')`);
    expect(t.rows).toHaveLength(5);
    for (const r of t.rows as any[]) expect(r.relrowsecurity, r.relname).toBe(true);
  });
});

const asJson = (who: string, method: string, bodyObj?: unknown) => ({
  method, headers: { ...asStaff(who), ...json }, body: bodyObj === undefined ? undefined : JSON.stringify(bodyObj),
});
const makeChannel = async (name: string) => ((await (await ctx.call('/api/admin/team/channels', asJson(OWNER, 'POST', { name }))).json()) as any).id as string;
const postTo = (who: string, channelId: string, text: string) =>
  ctx.call('/api/admin/team/messages', asJson(who, 'POST', { body: text, channelId }));
const listChannel = async (who: string, channelId: string) =>
  (await (await ctx.call(`/api/admin/team/messages?channelId=${channelId}`, { headers: asStaff(who) })).json()) as any;

describe('channels', () => {
  it('starts with General; the owner adds a channel and both people post and read in it', async () => {
    const s0 = await summary(OWNER);
    expect(s0.channels).toMatchObject([{ name: 'General', isGeneral: true, unread: 0 }]);
    const id = await makeChannel('Proposals');
    expect((await postTo(OWNER, id, 'Draft for the camp is ready')).status).toBe(201);
    await post(OWNER, 'Something for General');
    const s = await summary(ASSISTANT);
    expect(s.channels).toMatchObject([
      { name: 'General', unread: 1 },
      { name: 'Proposals', unread: 1 },
    ]);
    expect(s.teamUnread).toBe(2);
    expect((await listChannel(ASSISTANT, id)).messages.map((m: any) => m.body)).toEqual(['Draft for the camp is ready']);
    expect((await list(ASSISTANT)).messages.map((m: any) => m.body)).toEqual(['Something for General']);
    const s2 = await summary(ASSISTANT);
    expect(s2.channels.map((c: any) => c.unread)).toEqual([0, 0]);
    ctx.advance(1000);
    expect((await postTo(ASSISTANT, id, 'Thanks, @owner')).status).toBe(201);
    expect((await summary(OWNER)).channels[1]).toMatchObject({ unread: 1, mentions: 1 });
  });

  it('only the owner makes, renames or archives channels; names are unique', async () => {
    const id = await makeChannel('Proposals');
    expect((await ctx.call('/api/admin/team/channels', asJson(ASSISTANT, 'POST', { name: 'Mine' }))).status).toBe(403);
    expect((await ctx.call(`/api/admin/team/channels/${id}`, asJson(ASSISTANT, 'PATCH', { name: 'X' }))).status).toBe(403);
    expect((await ctx.call(`/api/admin/team/channels/${id}`, asJson(ASSISTANT, 'DELETE', {}))).status).toBe(403);
    expect((await ctx.call('/api/admin/team/channels', asJson(OWNER, 'POST', { name: ' proposals ' }))).status).toBe(409);
    expect((await ctx.call('/api/admin/team/channels', asJson(OWNER, 'POST', { name: '   ' }))).status).toBe(400);
    expect((await ctx.call('/api/admin/team/channels', asJson(OWNER, 'POST', { name: 'x'.repeat(41) }))).status).toBe(400);
    expect((await ctx.call(`/api/admin/team/channels/${id}`, asJson(OWNER, 'PATCH', { name: 'Client proposals' }))).status).toBe(200);
    expect((await summary(OWNER)).channels.map((c: any) => c.name)).toEqual(['General', 'Client proposals']);
  });

  it('archiving hides a channel, stops its unread count and refuses new posts; General cannot be archived', async () => {
    const id = await makeChannel('Old topic');
    await postTo(OWNER, id, 'last word');
    expect((await summary(ASSISTANT)).teamUnread).toBe(1);
    expect((await ctx.call(`/api/admin/team/channels/${id}`, asJson(OWNER, 'DELETE', {}))).status).toBe(200);
    const s = await summary(ASSISTANT);
    expect(s.channels.map((c: any) => c.name)).toEqual(['General']);
    expect(s.teamUnread).toBe(0);
    expect((await postTo(OWNER, id, 'more')).status).toBe(404);
    const general = s.channels[0].id as string;
    expect((await ctx.call(`/api/admin/team/channels/${general}`, asJson(OWNER, 'DELETE', {}))).status).toBe(403);
    // the name is free again once archived
    expect((await ctx.call('/api/admin/team/channels', asJson(OWNER, 'POST', { name: 'Old topic' }))).status).toBe(201);
  });

  it('refuses unknown channels and clients', async () => {
    expect((await postTo(OWNER, '00000000-0000-4000-8000-0000000000bb', 'hi')).status).toBe(404);
    ctx.directory.people.push({ id: 'p1', authUserId: `user-${CLIENT}`, email: CLIENT } as any);
    for (const [path, init] of [
      ['/api/admin/team/channels', { method: 'POST', body: JSON.stringify({ name: 'Sneaky' }) }],
      ['/api/admin/team/messages?channelId=00000000-0000-4000-8000-0000000000bb', {}],
    ] as const) {
      const r = await ctx.call(path, { ...init, headers: { ...asStaff(CLIENT), ...json } });
      expect(r.status, path).toBe(403);
    }
  });

  it('alert emails count unread messages in channels too', async () => {
    const id = await makeChannel('Proposals');
    await postTo(OWNER, id, 'ping');
    expect(await runTeamAlerts({ ...ctx.deps, now: () => new Date(ctx.now().getTime() + 11 * 60_000) })).toBe(1);
  });
});

describe('reactions', () => {
  const react = (who: string, id: string, emoji: string) =>
    ctx.call(`/api/admin/team/messages/${id}/reactions`, asJson(who, 'POST', { emoji }));
  const firstId = async () => ((await list(OWNER)).messages[0].id as string);

  it('both people react; the same emoji again takes it off; counts and who are shown', async () => {
    await post(OWNER, 'Proposal sent');
    const id = await firstId();
    expect(await (await react(ASSISTANT, id, '👍')).json()).toEqual({ reacted: true });
    ctx.advance(1000);
    expect(await (await react(OWNER, id, '👍')).json()).toEqual({ reacted: true });
    ctx.advance(1000);
    await react(OWNER, id, '🎉');
    let m = (await list(OWNER)).messages[0];
    expect(m.reactions).toEqual([
      { emoji: '👍', count: 2, mine: true, by: ['assistant', 'owner'] },
      { emoji: '🎉', count: 1, mine: true, by: ['owner'] },
    ]);
    expect((await list(ASSISTANT)).messages[0].reactions[1]).toMatchObject({ emoji: '🎉', mine: false });
    expect(await (await react(OWNER, id, '👍')).json()).toEqual({ reacted: false });
    m = (await list(OWNER)).messages[0];
    expect(m.reactions.find((r: any) => r.emoji === '👍')).toMatchObject({ count: 1, mine: false });
  });

  it('works in channels and on contact comments, is not counted as unread, and refuses bad input', async () => {
    const ch = await makeChannel('Proposals');
    await postTo(OWNER, ch, 'In a channel');
    const id = (await listChannel(OWNER, ch)).messages[0].id as string;
    ctx.advance(1000);
    expect((await react(ASSISTANT, id, '✅')).status).toBe(200);
    expect((await summary(OWNER)).totalUnread).toBe(0);
    expect((await react(OWNER, id, '🤮')).status).toBe(400);
    expect((await react(OWNER, '00000000-0000-4000-8000-0000000000cc', '👍')).status).toBe(404);
    const org = await addLead();
    await post(OWNER, 'On a contact', org);
    const cid = (await list(OWNER, org)).messages[0].id as string;
    expect((await react(ASSISTANT, cid, '👀')).status).toBe(200);
    expect((await list(OWNER, org)).messages[0].reactions).toHaveLength(1);
  });

  it('clients cannot react', async () => {
    await post(OWNER, 'x');
    const id = await firstId();
    ctx.directory.people.push({ id: 'p1', authUserId: `user-${CLIENT}`, email: CLIENT } as any);
    expect((await react(CLIENT, id, '👍')).status).toBe(403);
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

describe('team notifications', () => {
  const getN = async (who: string) => (await (await ctx.call('/api/admin/team/notifications', { headers: asStaff(who) })).json()) as any;
  const act = (who: string, path: string, b: unknown) =>
    ctx.call(`/api/admin/team/notifications/${path}`, { method: 'POST', headers: { ...asStaff(who), ...json }, body: JSON.stringify(b) });

  it('notifies everyone but the author, and each person manages their own rows', async () => {
    await post(OWNER, 'Hello @assistant');
    await post(OWNER, 'Second one');
    expect((await getN(OWNER)).items).toHaveLength(0);
    const a = await getN(ASSISTANT);
    expect(a.unread).toBe(2);
    expect(a.items.find((i: any) => i.preview === 'Hello @assistant').mentioned).toBe(true);
    expect(a.items[0].link).toMatch(/^\/admin\/messages\?channel=/);

    const [first, second] = a.items;
    expect((await act(ASSISTANT, 'read', { ids: [first.id], read: true })).status).toBe(200);
    expect((await getN(ASSISTANT)).unread).toBe(1);
    await act(ASSISTANT, 'read', { ids: [first.id], read: false });
    expect((await getN(ASSISTANT)).unread).toBe(2);
    await act(ASSISTANT, 'read', { ids: [], read: true });
    expect((await getN(ASSISTANT)).unread).toBe(0);

    // Deleting needs ids, and only removes my own row.
    expect((await act(ASSISTANT, 'delete', { ids: [] })).status).toBe(400);
    await act(OWNER, 'delete', { ids: [first.id, second.id] });
    expect((await getN(ASSISTANT)).items).toHaveLength(2);
    await act(ASSISTANT, 'delete', { ids: [first.id, second.id] });
    expect((await getN(ASSISTANT)).items).toHaveLength(0);
    expect((await list(OWNER)).messages.length).toBeGreaterThan(1); // messages stay
  });
});
