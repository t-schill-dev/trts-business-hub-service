import { PGlite } from '@electric-sql/pglite';
import { beforeEach, describe, expect, it } from 'vitest';
import { stepItem } from '../src/contract';
import { runNotificationEmails } from '../src/lib/notifications';
import { FakeMailer, setup } from './helpers';
import { freshDatabase, PgDb } from './pgDb';

// Small fixes (migration 0058): reminder switch on step templates, the optional intake form step, one owner email per decision.
const OWNER = '00000000-0000-4000-8000-000000000001';
let pg: PGlite;
let db: PgDb;
let ctx: ReturnType<typeof setup>;
let mailer: FakeMailer;

beforeEach(async () => {
  pg = await freshDatabase();
  db = new PgDb(pg);
  await pg.query(`insert into portal.admins (id, email, role) values ($1, 'owner@trts.example', 'owner')`, [OWNER]);
  mailer = new FakeMailer();
  ctx = setup({ db, mailer });
});

describe('step templates and the reminder switch', () => {
  it('the default list carries the reminder switch, and the optional intake form step is off by default with reminders Off', async () => {
    const t = await db.rpc<any>('admin_get_default_template', { stage: 'onboarding' });
    const intake = t.items.find((i: any) => i.title.startsWith('Intake form'));
    expect(intake).toMatchObject({ type: 'external_link', startsOff: true, reminderDaysBefore: null, link: null });
    // every other step starts at 2 days, and none of them starts off
    for (const i of t.items.filter((x: any) => x !== intake)) expect(i).toMatchObject({ reminderDaysBefore: 2, startsOff: false });
  });

  it('saving the list keeps each item\'s switch; a new step copies it from the template', async () => {
    const t = await db.rpc<any>('admin_get_default_template', { stage: 'onboarding' });
    const items = t.items.map((i: any, n: number) => ({ ...i, reminderDaysBefore: n === 0 ? 5 : i.reminderDaysBefore }));
    await db.rpc('admin_save_default_template', { adminId: OWNER, stage: 'onboarding', items });
    const again = await db.rpc<any>('admin_get_default_template', { stage: 'onboarding' });
    expect(again.items[0].reminderDaysBefore).toBe(5);
    expect(again.items.at(-1)).toMatchObject({ startsOff: true, reminderDaysBefore: null });

    const org = (await pg.query<{ id: string }>(`insert into portal.organizations (name) values ('Harbor') returning id`)).rows[0]!.id;
    const pr = (await pg.query<{ id: string }>(`insert into portal.projects (organization_id, name) values ($1, 'Course') returning id`, [org])).rows[0]!.id;
    await pg.query(`select portal.insert_steps($1, $2::jsonb)`, [pr, JSON.stringify([
      { type: 'acknowledge', title: 'Default switch' },
      { type: 'external_link', title: 'Switch Off', reminderDaysBefore: null },
      { type: 'acknowledge', title: 'Five days', reminderDaysBefore: 5 },
    ])]);
    const rows = (await pg.query<{ title: string; reminder_days_before: number | null }>(`select title, reminder_days_before from portal.steps where project_id = $1 order by sort_order`, [pr])).rows;
    expect(rows.map((r) => [r.title, r.reminder_days_before])).toEqual([['Default switch', 2], ['Switch Off', null], ['Five days', 5]]);
  });

  it('refuses a switch outside 1 to 14 days', async () => {
    const org = (await pg.query<{ id: string }>(`insert into portal.organizations (name) values ('Harbor') returning id`)).rows[0]!.id;
    const pr = (await pg.query<{ id: string }>(`insert into portal.projects (organization_id, name) values ($1, 'Course') returning id`, [org])).rows[0]!.id;
    await expect(pg.query(`select portal.insert_steps($1, $2::jsonb)`, [pr, JSON.stringify([{ type: 'acknowledge', title: 'x', reminderDaysBefore: 30 }])])).rejects.toThrow();
  });
});

describe('the step list in the contract', () => {
  it('carries the reminder switch (1 to 14 days, null = Off) and the starts-off flag, and the intake step takes a Tally link', () => {
    const ok = stepItem.parse({ type: 'external_link', title: 'Intake form (optional)', link: 'https://tally.so/r/abc123', reminderDaysBefore: null, startsOff: true });
    expect(ok).toMatchObject({ reminderDaysBefore: null, startsOff: true, link: 'https://tally.so/r/abc123' });
    expect(stepItem.parse({ type: 'info', title: 'x' }).reminderDaysBefore).toBeUndefined();
    expect(stepItem.safeParse({ type: 'info', title: 'x', reminderDaysBefore: 30 }).success).toBe(false);
    expect(stepItem.safeParse({ type: 'external_link', title: 'x', link: 'http://tally.so/r/abc' }).success).toBe(false);
  });
});

describe('one email to the owner for a decision with a comment', () => {
  async function seed() {
    const o = (await pg.query<{ id: string }>(`insert into portal.organizations (name, people_limit) values ('Harbor', 3) returning id`)).rows[0]!.id;
    const approver = (await pg.query<{ id: string }>(`insert into portal.people (organization_id, email, display_name) values ($1, 'a@harbor.example', 'Dana') returning id`, [o])).rows[0]!.id;
    const project = (await pg.query<{ id: string }>(`insert into portal.projects (organization_id, name, approver_person_id) values ($1, 'Course', $2) returning id`, [o, approver])).rows[0]!.id;
    await db.rpc('admin_move_to_project_phase', { adminId: OWNER, projectId: project });
    const design = (await pg.query<{ id: string }>(`select id from portal.deliverables where project_id = $1 limit 1`, [project])).rows[0]!.id;
    const doc = (await pg.query<{ id: string }>(
      `insert into portal.documents (organization_id, folder, display_name, r2_key, size_bytes, content_type, status, uploaded_by_admin, ready_at)
       values ($1, 'from_owner', 'd.pdf', 'k', 10, 'application/pdf', 'ready', $2, now()) returning id`, [o, OWNER])).rows[0]!.id;
    await db.rpc('admin_post_round', { adminId: OWNER, deliverableId: design, documentId: doc, now: '2026-12-01T15:00:00Z' });
    const round = (await pg.query<{ id: string }>(`select id from portal.deliverable_rounds where organization_id = $1`, [o])).rows[0]!.id;
    return { org: o, approver, round };
  }
  const deps = () => ({ ...ctx.deps, now: () => new Date('2026-12-08T15:00:00Z') });

  it('a decision with a comment adds no "wrote in a deliverable" email (the decision alert is the one), but the bell keeps it', async () => {
    const a = await seed();
    await db.rpc('client_decide_round', { personId: a.approver, roundId: a.round, outcome: 'changes_requested', comment: 'Please add the glossary', now: '2026-12-02T15:00:00Z' });
    await runNotificationEmails(deps());
    expect(mailer.notices.filter((n) => n.kind === 'owner_event' && /wrote in a deliverable/.test(n.title))).toHaveLength(0);
    const row = (await pg.query<{ email_state: string }>(`select email_state from portal.notifications where event = 'comment_round' and recipient_admin_id is not null`)).rows;
    expect(row).toEqual([{ email_state: 'none' }]);
  });

  it('a plain comment from the client team (no decision) still emails the owner once', async () => {
    const a = await seed();
    await db.rpc('client_add_round_comment', { personId: a.approver, roundId: a.round, body: 'A question about page 2', now: '2026-12-02T15:00:00Z' });
    await runNotificationEmails(deps());
    await runNotificationEmails(deps());
    expect(mailer.notices.filter((n) => /wrote in a deliverable/.test(n.title))).toHaveLength(1);
  });
});
