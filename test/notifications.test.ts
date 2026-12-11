import { PGlite } from '@electric-sql/pglite';
import { beforeEach, describe, expect, it } from 'vitest';
import { DbError } from '../src/lib/db';
import { noticeEmail } from '../src/lib/mailer';
import { runNotificationEmails, runReminders } from '../src/lib/notifications';
import { FakeMailer, setup } from './helpers';
import { freshDatabase, PgDb } from './pgDb';

// Notifications, the bell and reminders (migration 0055), on the real migrations in an in-memory Postgres.
const OWNER = '00000000-0000-4000-8000-000000000001';
const ASSISTANT = '00000000-0000-4000-8000-000000000002';
const owner = 'owner@trts.example';
const assistant = 'assistant@trts.example';
// December 2026 is Eastern Standard Time (UTC minus 5). Tuesday the 8th, 10:00 Eastern:
const TUE_10 = '2026-12-08T15:00:00Z';
const ago = (iso: string, minutes: number) => new Date(new Date(iso).getTime() + minutes * 60_000).toISOString();
let pg: PGlite;
let db: PgDb;
let ctx: ReturnType<typeof setup>;
let mailer: FakeMailer;
const deps = (iso: string) => ({ ...ctx.deps, now: () => new Date(iso) });
const refused = async (p: Promise<unknown>, reason: string) => {
  const e = await p.then(() => null, (x) => x);
  expect(e).toBeInstanceOf(DbError);
  expect((e as DbError).reason).toBe(reason);
};

async function seed(name: string) {
  const o = (await pg.query<{ id: string }>(`insert into portal.organizations (name, people_limit) values ($1, 4) returning id`, [name])).rows[0]!.id;
  const person = async (email: string) => (await pg.query<{ id: string }>(`insert into portal.people (organization_id, email, display_name) values ($1, $2, $2) returning id`, [o, email])).rows[0]!.id;
  const approver = await person(`approver@${name}.example`);
  const member = await person(`member@${name}.example`);
  const project = (await pg.query<{ id: string }>(`insert into portal.projects (organization_id, name, approver_person_id) values ($1, $2, $3) returning id`, [o, `${name} course`, approver])).rows[0]!.id;
  await db.rpc('admin_move_to_project_phase', { adminId: OWNER, projectId: project });
  const design = (await pg.query<{ id: string }>(`select id from portal.deliverables where project_id = $1 limit 1`, [project])).rows[0]!.id;
  return { org: o, approver, member, project, design };
}
const step = async (project: string, over: { due: string; forWhom?: string; days?: number | null; title?: string; n?: number }) =>
  (await pg.query<{ id: string }>(
    `insert into portal.steps (project_id, type, for_whom, title, sort_order, due_at, reminder_days_before)
     values ($1, 'info', $2, $3, $4, $5, $6) returning id`,
    [project, over.forWhom ?? 'client_team', over.title ?? 'Sign the agreement', over.n ?? 100 + Math.floor(Math.random() * 1000), over.due, over.days === undefined ? 2 : over.days])).rows[0]!.id;

beforeEach(async () => {
  pg = await freshDatabase();
  db = new PgDb(pg);
  await pg.query(`insert into portal.admins (id, email, role) values ($1, $2, 'owner'), ($3, $4, 'assistant')`, [OWNER, owner, ASSISTANT, assistant]);
  mailer = new FakeMailer();
  ctx = setup({ db, mailer });
  ctx.directory.admins.push({ id: OWNER, authUserId: `user-${owner}`, email: owner, role: 'owner' }, { id: ASSISTANT, authUserId: `user-${assistant}`, email: assistant, role: 'assistant' });
  ctx.auth.verifiedFactors.set(`user-${owner}`, 'f1');
  ctx.auth.verifiedFactors.set(`user-${assistant}`, 'f2');
});

describe('event notifications and emails', () => {
  it('a "This week" note reaches every active person once, in the bell and by email, and never twice', async () => {
    const a = await seed('harbor');
    const b = await seed('pine');
    await db.rpc('admin_publish_weekly_update', { adminId: OWNER, projectId: a.project, summary: 'SECRET-SUMMARY', now: TUE_10 });
    const bell = await db.rpc<any>('client_notifications', { personId: a.member });
    expect(bell.unread).toBe(1);
    expect(bell.items[0]).toMatchObject({ event: 'weekly_update', link: '/', read: false });
    expect((await db.rpc<any>('client_notifications', { personId: b.member })).items).toEqual([]);
    expect(await runNotificationEmails(deps(TUE_10))).toBe(2);
    expect(mailer.notices.map((n) => n.to).sort()).toEqual([`approver@harbor.example`, `member@harbor.example`]);
    expect(mailer.notices.every((n) => n.kind === 'client_event')).toBe(true);
    expect(await runNotificationEmails(deps(TUE_10))).toBe(0);
    // the words of the note are never in the email
    for (const n of mailer.notices) {
      const e = noticeEmail(n, { portalUrl: 'https://portal.example', brandName: 'TRTS', ownerName: 'O', ownerTitle: 'T', contactEmail: 'x@example.org' });
      expect(e.text + e.html + e.subject).not.toContain('SECRET-SUMMARY');
      expect(e.text).toContain('https://portal.example/');
    }
  });

  it('a client writing in Messages alerts the owner once, never copies the text, and does not alert the client', async () => {
    const a = await seed('harbor');
    await pg.query(`insert into portal.project_comments (organization_id, project_id, author_person_id, body) values ($1, $2, $3, 'PRIVATE-WORDS')`, [a.org, a.project, a.member]);
    expect(await runNotificationEmails(deps(TUE_10))).toBe(1);
    expect(mailer.notices[0]).toMatchObject({ to: owner, kind: 'owner_event', title: 'harbor wrote in Messages' });
    expect(JSON.stringify(mailer.notices)).not.toContain('PRIVATE-WORDS');
    expect((await db.rpc<any>('client_notifications', { personId: a.member })).items).toEqual([]);
    // the owner's reply tells the client team instead
    await pg.query(`insert into portal.project_comments (organization_id, project_id, author_admin_id, body) values ($1, $2, $3, 'reply')`, [a.org, a.project, OWNER]);
    expect((await db.rpc<any>('client_notifications', { personId: a.member })).items[0]).toMatchObject({ event: 'comment_message', link: '/messages' });
  });

  it('covers a posted round, a sent invoice, a client upload, a new requirement, a finished step and an approved change request', async () => {
    const a = await seed('harbor');
    const doc = (await pg.query<{ id: string }>(
      `insert into portal.documents (organization_id, folder, display_name, r2_key, size_bytes, content_type, status, uploaded_by_admin, ready_at)
       values ($1, 'from_owner', 'v1.pdf', 'k1', 10, 'application/pdf', 'ready', $2, now()) returning id`, [a.org, OWNER])).rows[0]!.id;
    await db.rpc('admin_post_round', { adminId: OWNER, deliverableId: a.design, documentId: doc, now: TUE_10 });
    await pg.query(`insert into portal.invoices (organization_id, project_id, label, amount_cents, status, sent_on, created_by_admin) values ($1, $2, 'Deposit', 1000, 'sent', '2026-12-08', $3)`, [a.org, a.project, OWNER]);
    await pg.query(`insert into portal.documents (organization_id, folder, display_name, r2_key, size_bytes, content_type, status, uploaded_by_person, ready_at) values ($1, 'from_client', 'x.pdf', 'k2', 10, 'application/pdf', 'ready', $2, now())`, [a.org, a.member]);
    const req = await db.rpc<any>('client_add_requirement', { personId: a.member, body: 'More please', now: TUE_10 });
    const s = await step(a.project, { due: '2026-12-20T17:00:00Z' });
    await pg.query(`update portal.steps set status = 'done', completed_by = $2, completed_at = now() where id = $1`, [s, a.member]);
    await db.rpc('admin_triage_requirement', { adminId: OWNER, requirementId: req.requirements[0].id, status: 'change_request', impactNote: '4 hours', now: TUE_10 });
    await db.rpc('client_approve_requirement', { personId: a.approver, requirementId: req.requirements[0].id, now: TUE_10 });
    const events = (await pg.query<{ event: string; who: string }>(
      `select event, case when recipient_admin_id is null then 'client' else 'owner' end as who from portal.notifications order by created_at, event`)).rows;
    const has = (event: string, who: string) => events.some((e) => e.event === event && e.who === who);
    expect(has('round_posted', 'client')).toBe(true);
    expect(has('invoice_sent', 'client')).toBe(true);
    expect(has('client_upload', 'owner')).toBe(true);
    expect(has('requirement_added', 'owner')).toBe(true);
    expect(has('step_done', 'owner')).toBe(true);
    expect(has('change_request_approved', 'owner')).toBe(true);
    // only the named approver is asked to approve the change request
    const waiting = (await pg.query<{ recipient_person_id: string }>(`select recipient_person_id from portal.notifications where event = 'change_request_waiting'`)).rows;
    expect(waiting.map((w) => w.recipient_person_id)).toEqual([a.approver]);
  });

  it('a file that belongs to a round is announced once, by the round, not as a separate file', async () => {
    const a = await seed('harbor');
    const doc = (await pg.query<{ id: string }>(
      `insert into portal.documents (organization_id, folder, display_name, r2_key, size_bytes, content_type, status, uploaded_by_admin, ready_at)
       values ($1, 'from_owner', 'v1.pdf', 'k1', 10, 'application/pdf', 'ready', $2, now()) returning id`, [a.org, OWNER])).rows[0]!.id;
    await db.rpc('admin_post_round', { adminId: OWNER, deliverableId: a.design, documentId: doc, now: TUE_10 });
    const loose = (await pg.query<{ id: string }>(
      `insert into portal.documents (organization_id, folder, display_name, r2_key, size_bytes, content_type, status, uploaded_by_admin, ready_at)
       values ($1, 'from_owner', 'notes.pdf', 'k3', 10, 'application/pdf', 'ready', $2, now()) returning id`, [a.org, OWNER])).rows[0]!.id;
    expect(loose).toBeTruthy();
    await pg.query(`update portal.notifications set created_at = $1`, [TUE_10]); // the test clock, not the wall clock
    // too soon: the plain file notice waits 10 minutes; the round notice goes at once
    await runNotificationEmails(deps(TUE_10));
    expect(mailer.notices.map((n) => n.title).filter((t) => t.startsWith('A new file'))).toEqual([]);
    await runNotificationEmails(deps(ago(TUE_10, 24 * 60)));
    expect(mailer.notices.filter((n) => n.title === 'A new file is in Files').length).toBe(2); // notes.pdf, one per person
    expect(mailer.notices.filter((n) => n.title.startsWith('A new round is ready')).length).toBe(2);
    const bell = (await db.rpc<any>('client_notifications', { personId: a.member })).items.map((i: any) => i.event).sort();
    expect(bell).toEqual(['file_added', 'round_posted']);
  });

  it('retries a failed email, and stops after 3 tries', async () => {
    const a = await seed('harbor');
    await db.rpc('admin_publish_weekly_update', { adminId: OWNER, projectId: a.project, summary: 'x', now: TUE_10 });
    mailer.failFor.add('member@harbor.example');
    expect(await runNotificationEmails(deps(TUE_10))).toBe(1);
    expect(await runNotificationEmails(deps(TUE_10))).toBe(0);
    expect(await runNotificationEmails(deps(TUE_10))).toBe(0);
    expect(await runNotificationEmails(deps(TUE_10))).toBe(0);
    const row = (await pg.query<any>(`select email_state, email_tries from portal.notifications n join portal.people p on p.id = n.recipient_person_id where p.email = 'member@harbor.example'`)).rows[0];
    expect(row).toMatchObject({ email_state: 'gave_up', email_tries: 3 });
  });

  it('the bell: unread count, mark one, mark all; and an archived client gets nothing', async () => {
    const a = await seed('harbor');
    const b = await seed('pine');
    await pg.query(`update portal.organizations set archived_at = now() where id = $1`, [b.org]);
    await db.rpc('admin_publish_weekly_update', { adminId: OWNER, projectId: a.project, summary: 'one', now: TUE_10 });
    await db.rpc('admin_publish_weekly_update', { adminId: OWNER, projectId: a.project, summary: 'two', now: ago(TUE_10, 60) });
    await db.rpc('admin_publish_weekly_update', { adminId: OWNER, projectId: b.project, summary: 'archived', now: TUE_10 });
    expect((await db.rpc<any>('client_notifications', { personId: b.member })).items).toEqual([]);
    const bell = await db.rpc<any>('client_notifications', { personId: a.member });
    expect(bell.unread).toBe(2);
    const one = await db.rpc<any>('client_read_notifications', { personId: a.member, notificationId: bell.items[0].id, now: TUE_10 });
    expect(one.unread).toBe(1);
    // another person cannot mark it
    const other = await db.rpc<any>('client_read_notifications', { personId: a.approver, notificationId: bell.items[1].id, now: TUE_10 });
    expect(other.unread).toBe(2);
    expect((await db.rpc<any>('client_read_notifications', { personId: a.member, now: TUE_10 })).unread).toBe(0);
  });
});

describe('reminders', () => {
  it('sends one reminder 2 days before due, inside the window, and never again', async () => {
    const a = await seed('harbor');
    // due Thursday 10 Dec 12:00 Eastern (17:00Z)
    const s = await step(a.project, { due: '2026-12-10T17:00:00Z', title: 'Sign the agreement' });
    expect(await runReminders(deps(TUE_10))).toBe(2); // both people on the client team
    const rows = (await pg.query<{ id: string; state: string }>(`select id, state from portal.reminders_sent`)).rows;
    expect(rows.map((r) => r.state)).toEqual(['sent', 'sent']);
    expect(mailer.notices.map((n) => n.idempotencyKey).sort()).toEqual(rows.map((r) => `reminder-${r.id}`).sort());
    expect(mailer.notices[0]).toMatchObject({ kind: 'reminder', title: 'Sign the agreement', dueOn: '2026-12-10', link: '/getting-started' });
    expect(await runReminders(deps(ago(TUE_10, 5)))).toBe(0);
    expect(await runReminders(deps(ago(TUE_10, 24 * 60)))).toBe(0); // the next day: still just once
    const log = (await pg.query<{ event: string }>(`select event from portal.activity_log where event = 'reminder_sent'`)).rows;
    expect(log).toHaveLength(2);
    expect(s).toBeTruthy();
  });

  it('is silent outside 9:00 to 17:00 Eastern and on weekends, then sends when the window opens', async () => {
    const a = await seed('harbor');
    await step(a.project, { due: '2026-12-10T17:00:00Z' });
    expect(await runReminders(deps('2026-12-08T13:59:00Z'))).toBe(0); // 8:59 Eastern
    expect(await runReminders(deps('2026-12-08T22:00:00Z'))).toBe(0); // 17:00 Eastern
    expect(await runReminders(deps('2026-12-08T03:00:00Z'))).toBe(0); // 22:00 Monday night
    expect(mailer.notices).toEqual([]);
    expect(await runReminders(deps('2026-12-08T14:00:00Z'))).toBe(2); // 9:00 Eastern
    const b = await seed('pine');
    await step(b.project, { due: '2026-12-14T17:00:00Z' }); // Monday 14th: reminder day is Saturday the 12th
    expect(await runReminders(deps('2026-12-12T16:00:00Z'))).toBe(0); // Saturday
    expect(await runReminders(deps('2026-12-14T15:00:00Z'))).toBe(2); // Monday, still not past due
  });

  it('skips reminders switched off, people who turned them off, finished or closed work, and the owner\'s own steps', async () => {
    const a = await seed('harbor');
    const off = await step(a.project, { due: '2026-12-10T17:00:00Z', days: null, title: 'Optional survey' });
    const done = await step(a.project, { due: '2026-12-10T17:00:00Z', title: 'Already done' });
    await step(a.project, { due: '2026-12-10T17:00:00Z', forWhom: 'owner', title: 'Owner work' });
    await pg.query(`update portal.steps set status = 'done' where id = $1`, [done]);
    await pg.query(`update portal.people set reminders_on = false where id = $1`, [a.member]);
    const far = await step(a.project, { due: '2026-12-30T17:00:00Z', title: 'Far away' });
    expect(await runReminders(deps(TUE_10))).toBe(0);
    expect(off && far).toBeTruthy();
    // the approver's setting is the only one left on: one step for them alone
    await step(a.project, { due: '2026-12-10T17:00:00Z', title: 'Wait list' });
    expect(await runReminders(deps(TUE_10))).toBe(1);
    expect(mailer.notices[0]!.to).toBe('approver@harbor.example');
    await pg.query(`update portal.projects set phase = 'closed' where id = $1`, [a.project]);
    await step(a.project, { due: '2026-12-10T17:00:00Z', title: 'After close' });
    expect(await runReminders(deps(ago(TUE_10, 5)))).toBe(0);
  });

  it('sends a round reminder to the named approver only, and not once a decision exists', async () => {
    const a = await seed('harbor');
    const doc = (await pg.query<{ id: string }>(
      `insert into portal.documents (organization_id, folder, display_name, r2_key, size_bytes, content_type, status, uploaded_by_admin, ready_at)
       values ($1, 'from_owner', 'v1.pdf', 'k1', 10, 'application/pdf', 'ready', $2, now()) returning id`, [a.org, OWNER])).rows[0]!.id;
    // posted Tuesday 1 Dec: five business days later is Tuesday 8 Dec
    await db.rpc('admin_post_round', { adminId: OWNER, deliverableId: a.design, documentId: doc, now: '2026-12-01T15:00:00Z' });
    expect(await runReminders(deps(TUE_10))).toBe(1);
    expect(mailer.notices[0]).toMatchObject({ to: 'approver@harbor.example', title: expect.stringContaining('Design'), link: '/project', dueOn: '2026-12-08' });
    const b = await seed('pine');
    const doc2 = (await pg.query<{ id: string }>(
      `insert into portal.documents (organization_id, folder, display_name, r2_key, size_bytes, content_type, status, uploaded_by_admin, ready_at)
       values ($1, 'from_owner', 'v2.pdf', 'k4', 10, 'application/pdf', 'ready', $2, now()) returning id`, [b.org, OWNER])).rows[0]!.id;
    await db.rpc('admin_post_round', { adminId: OWNER, deliverableId: b.design, documentId: doc2, now: '2026-12-01T15:00:00Z' });
    await db.rpc('client_decide_round', { personId: b.approver, roundId: (await pg.query<{ id: string }>(`select id from portal.deliverable_rounds where organization_id = $1`, [b.org])).rows[0]!.id, outcome: 'approved', comment: '', now: '2026-12-03T15:00:00Z' });
    expect(await runReminders(deps(ago(TUE_10, 5)))).toBe(0);
  });

  it('sends an action reminder to the client team, and a failed send is retried up to 3 times then stops', async () => {
    const a = await seed('harbor');
    await db.rpc('admin_create_action', { adminId: OWNER, organizationId: a.org, projectId: a.project, kind: 'documents', title: 'Send your logo', dueOn: '2026-12-10', now: TUE_10 });
    mailer.failFor.add('member@harbor.example');
    expect(await runReminders(deps(TUE_10))).toBe(1); // approver only; member's send failed
    expect(await runReminders(deps(ago(TUE_10, 5)))).toBe(0);
    expect(await runReminders(deps(ago(TUE_10, 10)))).toBe(0);
    expect(await runReminders(deps(ago(TUE_10, 15)))).toBe(0);
    const row = (await pg.query<any>(`select state, tries from portal.reminders_sent rs join portal.people p on p.id = rs.person_id where p.email = 'member@harbor.example'`)).rows[0];
    expect(row).toMatchObject({ state: 'gave_up', tries: 3 });
    // the unique key itself
    await expect(pg.query(`insert into portal.reminders_sent (kind, target_id, person_id, due_on) select kind, target_id, person_id, due_on from portal.reminders_sent limit 1`)).rejects.toThrow();
  });

  it('lists items 3 or more business days overdue for the owner and sends no email for them', async () => {
    const a = await seed('harbor');
    // Tuesday 8 Dec: due Thursday 3 Dec is 3 business days late (Fri, Mon, Tue); due Friday 4 Dec is 2
    await step(a.project, { due: '2026-12-03T17:00:00Z', days: null, title: 'Late three' });
    await step(a.project, { due: '2026-12-04T17:00:00Z', days: null, title: 'Late two' });
    const list = await db.rpc<any>('admin_overdue_items', { adminId: OWNER, now: TUE_10 });
    expect(list.items.map((i: any) => [i.title, i.businessDaysOverdue])).toEqual([['Late three', 3]]);
    expect(await runReminders(deps(TUE_10))).toBe(0);
    expect(mailer.notices).toEqual([]);
    await refused(db.rpc('admin_overdue_items', { adminId: '00000000-0000-4000-8000-0000000000ff', now: TUE_10 }), 'forbidden');
  });
});

describe('notification and reminder doors', () => {
  const as = (email: string, aal = 'aal1') => ({ Cookie: `trts_session=tok:user-${email}:${aal}` });
  const send = (method: string, path: string, data: unknown, headers: Record<string, string>) =>
    ctx.call(path, { method, headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(data) });

  it('a client reads the bell and turns reminders off for themselves only', async () => {
    const a = await seed('harbor');
    const b = await seed('pine');
    for (const x of [a, b]) {
      ctx.directory.people.push({ id: x.member, organizationId: x.org, authUserId: `user-${x === a ? 'ma' : 'mb'}`, email: x === a ? 'member@harbor.example' : 'member@pine.example', displayName: 'M' });
    }
    await db.rpc('admin_publish_weekly_update', { adminId: OWNER, projectId: a.project, summary: 'x', now: TUE_10 });
    const mine = await (await ctx.call('/api/me/notifications', { headers: as('ma'.replace('ma', 'ma')) })).json() as any;
    expect(mine.unread).toBe(1);
    expect(((await (await ctx.call('/api/me/notifications', { headers: as('mb') })).json()) as any).items).toEqual([]);
    expect(((await (await send('PUT', '/api/me/reminders', { on: false }, as('ma'))).json()) as any).remindersOn).toBe(false);
    expect((await pg.query<{ reminders_on: boolean }>(`select reminders_on from portal.people where id = $1`, [a.member])).rows[0]!.reminders_on).toBe(false);
    expect((await pg.query<{ reminders_on: boolean }>(`select reminders_on from portal.people where id = $1`, [b.member])).rows[0]!.reminders_on).toBe(true);
    expect((await ctx.call('/api/me/notifications')).status).toBe(401);
  });

  it('the owner sets the per-item switch; the assistant reads and cannot change it; a client cannot reach it', async () => {
    const a = await seed('harbor');
    ctx.directory.people.push({ id: a.member, organizationId: a.org, authUserId: 'user-ma', email: 'member@harbor.example', displayName: 'M' });
    const s = await step(a.project, { due: '2026-12-10T17:00:00Z' });
    const url = `/api/admin/reminders?organizationId=${a.org}`;
    const list = (await (await ctx.call(url, { headers: as(assistant, 'aal2') })).json()) as any;
    expect(list.items.find((i: any) => i.id === s)).toMatchObject({ kind: 'step', days: 2 });
    expect((await send('POST', '/api/admin/reminders', { kind: 'step', targetId: s, days: null }, as(assistant, 'aal2'))).status).toBe(403);
    const set = (await (await send('POST', '/api/admin/reminders', { kind: 'step', targetId: s, days: 3 }, as(owner, 'aal2'))).json()) as any;
    expect(set.items.find((i: any) => i.id === s).days).toBe(3);
    const off = (await (await send('POST', '/api/admin/reminders', { kind: 'step', targetId: s, days: null }, as(owner, 'aal2'))).json()) as any;
    expect(off.items.find((i: any) => i.id === s).days).toBeNull();
    expect((await send('POST', '/api/admin/reminders', { kind: 'step', targetId: s, days: 99 }, as(owner, 'aal2'))).status).toBe(400);
    expect((await ctx.call(url, { headers: as('ma') })).status).toBeGreaterThanOrEqual(401);
    expect((await ctx.call('/api/admin/overdue', { headers: as(assistant, 'aal2') })).status).toBe(200);
  });
});
