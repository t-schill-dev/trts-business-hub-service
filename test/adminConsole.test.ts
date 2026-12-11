import { beforeEach, describe, expect, it } from 'vitest';
import { FakeMailer, setup } from './helpers';
import { freshDatabase, PgDb } from './pgDb';
import type { PGlite } from '@electric-sql/pglite';

const owner = 'owner@trts.example';
const ADMIN_ID = '00000000-0000-4000-8000-000000000001';
const admin = (aal = 'aal2') => ({ Cookie: `trts_session=tok:user-${owner}:${aal}` });

let pg: PGlite;
let ctx: ReturnType<typeof setup>;

async function start(opts: { mailer?: FakeMailer | null } = {}) {
  pg = await freshDatabase();
  await pg.query(`insert into portal.admins (id, email) values ($1, $2)`, [ADMIN_ID, owner]);
  ctx = setup({ db: new PgDb(pg), mailer: opts.mailer });
  ctx.directory.admins.push({ id: ADMIN_ID, authUserId: `user-${owner}`, email: owner });
  ctx.auth.verifiedFactors.set(`user-${owner}`, 'factor-1');
  return ctx;
}

async function defaultSteps() {
  const res = await ctx.call('/api/admin/templates/default', { headers: admin() });
  // The wizard leaves out steps that start off (the optional intake form) unless the owner ticks them.
  return (((await res.json()) as any) as { items: { startsOff?: boolean }[] }).items.filter((i) => !i.startsOff);
}

async function wizard(overrides: Record<string, unknown> = {}) {
  return {
    organization: { name: 'Harbor Health', peopleLimit: 3 },
    project: { name: 'Onboarding course' },
    contacts: [
      { displayName: 'Dana Reyes', email: 'Dana@Harbor.example' },
      { displayName: 'Lee Park', email: 'lee@harbor.example' },
    ],
    approverIndex: 0,
    links: {
      agreement: 'https://app.pandadoc.com/s/abc',
      deposit_invoice: 'https://invoice.example/123',
      kickoff: 'https://cal.com/saige/30min',
    },
    steps: await defaultSteps(),
    ...overrides,
  };
}

async function createClient(overrides: Record<string, unknown> = {}) {
  const res = await ctx.post('/api/admin/clients', await wizard(overrides), admin());
  return { res, json: ((await res.json()) as any) as Record<string, any> };
}

async function client(id: string) {
  const res = await ctx.call(`/api/admin/clients/${id}`, { headers: admin() });
  return ((await res.json()) as any) as Record<string, any>;
}

beforeEach(async () => {
  await start();
});

describe('who can use the admin console', () => {
  const routes: [string, string][] = [
    ['GET', '/api/admin/clients'],
    ['POST', '/api/admin/clients'],
    ['GET', '/api/admin/clients/00000000-0000-4000-8000-0000000000aa'],
    ['POST', '/api/admin/clients/00000000-0000-4000-8000-0000000000aa/invitations'],
    ['POST', '/api/admin/people/00000000-0000-4000-8000-0000000000aa/remove'],
    ['POST', '/api/admin/projects/00000000-0000-4000-8000-0000000000aa/approver'],
    ['GET', '/api/admin/templates/default'],
    ['PUT', '/api/admin/templates/default'],
    ['DELETE', '/api/admin/notes/00000000-0000-4000-8000-0000000000aa'],
  ];

  it('refuses requests without a session', async () => {
    for (const [method, path] of routes) {
      const res = await ctx.send(method, path, method === 'GET' ? undefined : {});
      expect(res.status, `${method} ${path}`).toBe(401);
    }
  });

  it('refuses clients on every route', async () => {
    ctx.directory.people.push({
      id: 'p9',
      organizationId: 'o9',
      authUserId: 'user-client@x.example',
      email: 'client@x.example',
      displayName: 'C',
    });
    const h = { Cookie: 'trts_session=tok:user-client@x.example:aal1' };
    for (const [method, path] of routes) {
      const res = await ctx.send(method, path, {}, h);
      expect(res.status, `${method} ${path}`).toBe(403);
    }
  });

  it('refuses the admin until the authenticator step is done', async () => {
    for (const [method, path] of routes) {
      const res = await ctx.send(method, path, {}, admin('aal1'));
      expect(res.status, `${method} ${path}`).toBe(403);
      expect((await res.json()) as any).toEqual({ error: 'second_step_required' });
    }
  });
});

describe('Add client wizard', () => {
  it('saves a draft with people, approver and the onboarding steps with the links filled in', async () => {
    const { res, json } = await createClient();
    expect(res.status).toBe(201);
    expect(json.status).toBe('draft');
    expect(ctx.mailer!.constructor).toBe(FakeMailer);
    expect((ctx.mailer as FakeMailer).sent).toEqual([]);

    const c = await client(json.organizationId);
    expect(c.organization).toMatchObject({ name: 'Harbor Health', status: 'draft', peopleLimit: 3 });
    expect(c.people.map((p: any) => p.email)).toEqual(['dana@harbor.example', 'lee@harbor.example']);
    expect(c.people.every((p: any) => p.invitedAt === null)).toBe(true);
    const project = c.projects[0];
    expect(project.approverPersonId).toBe(c.people[0].id);
    expect(project.steps).toHaveLength(7);
    const bySlot = Object.fromEntries(project.steps.filter((s: any) => s.linkSlot).map((s: any) => [s.linkSlot, s.link]));
    expect(bySlot).toEqual({
      agreement: 'https://app.pandadoc.com/s/abc',
      deposit_invoice: 'https://invoice.example/123',
      kickoff: 'https://cal.com/saige/30min',
    });
    expect(c.activity.map((a: any) => a.event)).toEqual(['client_created']);
  });

  it('a draft person cannot get a sign-in code yet', async () => {
    const { json } = await createClient();
    const r = await pg.query(`select invited_at from portal.people where organization_id = $1`, [json.organizationId]);
    expect(r.rows.every((x: any) => x.invited_at === null)).toBe(true);
  });

  it('sends the invitations when asked, and opens sign-in only after the email went out', async () => {
    const { res, json } = await createClient({ send: true });
    expect(res.status).toBe(201);
    expect(json.status).toBe('active');
    expect(json.invitations.map((i: any) => i.result)).toEqual(['sent', 'sent']);

    const mailer = ctx.mailer as FakeMailer;
    expect(mailer.sent.map((m) => m.to)).toEqual(['dana@harbor.example', 'lee@harbor.example']);
    expect(mailer.sent[0]).toMatchObject({ displayName: 'Dana Reyes', organizationName: 'Harbor Health' });
    expect([...ctx.auth.users]).toEqual(['dana@harbor.example', 'lee@harbor.example']);

    const c = await client(json.organizationId);
    expect(c.organization.status).toBe('active');
    expect(c.people.every((p: any) => p.invitedAt !== null && p.inviteCount === 1)).toBe(true);
    expect(c.activity.map((a: any) => a.event).sort()).toEqual(['client_created', 'invitation_sent', 'invitation_sent']);
  });

  it('keeps a person uninvited when their email fails, and sends the rest', async () => {
    const mailer = new FakeMailer();
    mailer.failFor.add('lee@harbor.example');
    await start({ mailer });
    const { json } = await createClient({ send: true });
    expect(json.invitations.map((i: any) => i.result)).toEqual(['sent', 'failed']);
    const c = await client(json.organizationId);
    expect(c.people.map((p: any) => p.invitedAt !== null)).toEqual([true, false]);

    // "Send invitations" later picks up only the one still waiting.
    mailer.failFor.clear();
    const again = await ctx.post(`/api/admin/clients/${json.organizationId}/invitations`, {}, admin());
    expect(((await again.json()) as any).invitations).toHaveLength(1);
  });

  it('saves a draft and says so when email is not set up', async () => {
    await start({ mailer: null });
    const { res, json } = await createClient({ send: true });
    expect(res.status).toBe(201);
    expect(json).toMatchObject({ status: 'draft', invitationError: 'email_not_configured' });
    const inv = await ctx.post(`/api/admin/clients/${json.organizationId}/invitations`, {}, admin());
    expect(inv.status).toBe(503);
  });

  it('checks every input before saving', async () => {
    const bad: [string, Record<string, unknown>][] = [
      ['organization.name', { organization: { name: '  ' } }],
      ['organization.peopleLimit', { organization: { name: 'X', peopleLimit: 0 } }],
      ['contacts', { contacts: [] }],
      ['contacts[0].email', { contacts: [{ displayName: 'A', email: 'not-an-email' }] }],
      ['contacts[0].displayName', { contacts: [{ displayName: '', email: 'a@b.example' }] }],
      ['contacts', { contacts: [{ displayName: 'A', email: 'a@b.example' }, { displayName: 'B', email: 'A@b.example' }] }],
      ['approverIndex', { approverIndex: 5 }],
      ['links.agreement', { links: { agreement: 'http://insecure.example' } }],
      ['links.kickoff', { links: { kickoff: 'javascript:alert(1)' } }],
      ['steps', { steps: [] }],
      ['steps[0].type', { steps: [{ type: 'run_script', title: 'x' }] }],
    ];
    for (const [field, overrides] of bad) {
      const { res, json } = await createClient(overrides);
      expect(res.status, field).toBe(400);
      expect(json, field).toEqual({ error: 'invalid_input', field });
    }
    const list = (await (await ctx.call('/api/admin/clients', { headers: admin() })).json()) as any;
    expect(list.clients).toEqual([]);
  });

  it('refuses more contacts than the people limit', async () => {
    const { res } = await createClient({ organization: { name: 'Small', peopleLimit: 1 } });
    expect(res.status).toBe(409);
  });

  it('refuses an email that already belongs to another client or to the admin', async () => {
    await createClient();
    const dup = await createClient({
      organization: { name: 'Other' },
      contacts: [{ displayName: 'Dana', email: 'dana@harbor.example' }],
    });
    expect(dup.res.status).toBe(409);
    expect(dup.json).toEqual({ error: 'email_in_use' });

    const adminEmail = await createClient({
      organization: { name: 'Other' },
      contacts: [{ displayName: 'Me', email: owner }],
    });
    expect(adminEmail.res.status).toBe(409);
    // nothing half-saved
    const list = (await (await ctx.call('/api/admin/clients', { headers: admin() })).json()) as any;
    expect(list.clients).toHaveLength(1);
  });
});

describe('client list and client page', () => {
  it('lists clients with people and sign-in counts', async () => {
    const { json } = await createClient({ send: true });
    const dana = (await client(json.organizationId)).people[0];
    // two sign-ins this month (November), one in October
    await pg.query(
      `insert into portal.sign_in_log (person_id, organization_id, event, created_at) values
         ($1, $2, 'code_requested', '2026-11-10T15:00:00Z'),
         ($1, $2, 'signed_in', '2026-11-10T15:01:00Z'),
         ($1, $2, 'signed_in', '2026-11-11T15:01:00Z'),
         ($1, $2, 'signed_in', '2026-10-20T15:01:00Z')`,
      [dana.id, json.organizationId],
    );
    const list = ((await (await ctx.call('/api/admin/clients', { headers: admin() })).json()) as any).clients;
    expect(list[0]).toMatchObject({
      name: 'Harbor Health',
      status: 'active',
      peopleActive: 2,
      peopleLimit: 3,
      notInvited: 0,
      codesThisMonth: 1,
      signInsThisMonth: 2,
      lastClientSignIn: expect.stringContaining('2026-11-11'),
      projectName: 'Onboarding course',
      openSteps: 5, // the welcome and proposal steps count as done
    });
    const page = await client(json.organizationId);
    expect(page.people[0]).toMatchObject({ signInsThisMonth: 2, signInsLastMonth: 1, codesThisMonth: 1, codesLastMonth: 0 });
  });

  it('answers 404 for an unknown client and 400 for a malformed id', async () => {
    expect((await ctx.call('/api/admin/clients/00000000-0000-4000-8000-0000000000aa', { headers: admin() })).status).toBe(404);
    expect((await ctx.call('/api/admin/clients/abc', { headers: admin() })).status).toBe(400);
  });

  it('renames a client', async () => {
    const { json } = await createClient();
    const r = await ctx.send('PATCH', `/api/admin/clients/${json.organizationId}`, { name: 'Harbor Health Group' }, admin());
    expect(r.status).toBe(200);
    expect((await client(json.organizationId)).organization.name).toBe('Harbor Health Group');
  });
});

describe('people, approver and people limit', () => {
  it('adds a person and refuses one beyond the limit', async () => {
    const { json } = await createClient();
    const add = await ctx.post(
      `/api/admin/clients/${json.organizationId}/people`,
      { displayName: 'Sam', email: 'sam@harbor.example', sendInvitation: true },
      admin(),
    );
    expect(add.status).toBe(201);
    expect(((await add.json()) as any).invitation.result).toBe('sent');
    const over = await ctx.post(
      `/api/admin/clients/${json.organizationId}/people`,
      { displayName: 'Kim', email: 'kim@harbor.example' },
      admin(),
    );
    expect(over.status).toBe(409);
    expect((await over.json()) as any).toEqual({ error: 'people_limit' });
  });

  it('points the client record at its sign-in account when sending an invitation', async () => {
    const { json } = await createClient();
    const person = (await client(json.organizationId)).people[0];
    const links: unknown[][] = [];
    const real = ctx.directory.linkAuthUser.bind(ctx.directory);
    ctx.directory.linkAuthUser = async (...args) => {
      links.push(args);
      return real(...args);
    };
    const r = await ctx.post(`/api/admin/people/${person.id}/invitation`, {}, admin());
    expect(r.status).toBe(200);
    expect(links).toEqual([['person', person.id, `user-${person.email}`]]);
  });

  it('resends an invitation at most once a minute', async () => {
    const { json } = await createClient({ send: true });
    const lee = (await client(json.organizationId)).people[1];
    const soon = await ctx.post(`/api/admin/people/${lee.id}/invitation`, {}, admin());
    expect(soon.status).toBe(429);
    ctx.advance(61_000);
    const later = await ctx.post(`/api/admin/people/${lee.id}/invitation`, {}, admin());
    expect(later.status).toBe(200);
    const page = await client(json.organizationId);
    expect(page.people[1].inviteCount).toBe(2);
    expect(page.activity.map((a: any) => a.event)).toContain('invitation_resent');
  });

  it('asks for the authenticator code again before removing a person', async () => {
    const { json } = await createClient({ send: true });
    const lee = (await client(json.organizationId)).people[1];
    await pg.query(`update portal.people set auth_user_id = gen_random_uuid() where id = $1`, [lee.id]);

    expect((await ctx.post(`/api/admin/people/${lee.id}/remove`, {}, admin())).status).toBe(400);
    const wrong = await ctx.post(`/api/admin/people/${lee.id}/remove`, { totpCode: '000000' }, admin());
    expect(wrong.status).toBe(401);
    expect((await wrong.json()) as any).toEqual({ error: 'authenticator_code_wrong' });

    const ok = await ctx.post(`/api/admin/people/${lee.id}/remove`, { totpCode: '123456' }, admin());
    expect(ok.status).toBe(200);
    expect(ctx.auth.signedOut).toHaveLength(1);
    const page = await client(json.organizationId);
    expect(page.people.find((p: any) => p.id === lee.id).active).toBe(false);
    expect(page.activity.map((a: any) => a.event)).toContain('person_removed');
  });

  it('reactivates a removed person so the same email can sign in again', async () => {
    const { json } = await createClient({ send: true });
    const lee = (await client(json.organizationId)).people[1];
    expect((await ctx.post(`/api/admin/people/${lee.id}/remove`, { totpCode: '123456' }, admin())).status).toBe(200);

    const wrong = await ctx.post(`/api/admin/people/${lee.id}/reactivate`, { totpCode: '000000' }, admin());
    expect(wrong.status).toBe(401);
    const ok = await ctx.post(`/api/admin/people/${lee.id}/reactivate`, { totpCode: '123456' }, admin());
    expect(ok.status).toBe(200);
    const page = await client(json.organizationId);
    expect(page.people.find((p: any) => p.id === lee.id).active).toBe(true);
    expect(page.activity.map((a: any) => a.event)).toContain('person_reactivated');
  });

  it('archives a client out of the list and restores it', async () => {
    const { json } = await createClient();
    const orgId = json.organizationId;
    const archived = await ctx.post(`/api/admin/clients/${orgId}/archive`, { archived: true }, admin());
    expect(archived.status).toBe(200);
    const listed = (await (await ctx.call('/api/admin/clients', { headers: admin() })).json()) as any;
    expect(listed.clients.find((c: any) => c.id === orgId).archivedAt).not.toBeNull();

    const restored = await ctx.post(`/api/admin/clients/${orgId}/archive`, { archived: false }, admin());
    expect(restored.status).toBe(200);
    const again = (await (await ctx.call('/api/admin/clients', { headers: admin() })).json()) as any;
    expect(again.clients.find((c: any) => c.id === orgId).archivedAt).toBeNull();
  });

  it('archiving sets the client inactive and restoring sets it active again', async () => {
    const { json } = await createClient();
    const orgId = json.organizationId;
    const active = async () => (await pg.query<{ active: boolean }>(`select active from portal.organizations where id = $1`, [orgId])).rows[0]!.active;
    expect(await active()).toBe(true);
    await ctx.post(`/api/admin/clients/${orgId}/archive`, { archived: true }, admin());
    expect(await active()).toBe(false);
    const contacts = (await (await ctx.call('/api/admin/crm/contacts', { headers: admin() })).json()) as any;
    const row = contacts.contacts.find((x: any) => x.organizationId === orgId);
    expect(row.active).toBe(false);
    expect(row.emails).toEqual(['dana@harbor.example', 'lee@harbor.example']);
    await ctx.post(`/api/admin/clients/${orgId}/archive`, { archived: false }, admin());
    expect(await active()).toBe(true);
  });

  it('the owner closes a project by hand, once', async () => {
    const { json } = await createClient();
    const first = await ctx.post(`/api/admin/projects/${json.projectId}/close`, {}, admin());
    expect(first.status).toBe(200);
    const row = (await pg.query<{ phase: string; closed_at: string | null }>(`select phase, closed_at from portal.projects where id = $1`, [json.projectId])).rows[0]!;
    expect(row.phase).toBe('closed');
    expect(row.closed_at).not.toBeNull();
    const again = await ctx.post(`/api/admin/projects/${json.projectId}/close`, {}, admin());
    expect(again.status).toBeGreaterThanOrEqual(400);
    const page = await client(json.organizationId);
    expect(page.activity.map((a: any) => a.event)).toContain('project_closed');
  });

  it('deletes a client for good: needs the name and the code, removes everything and the stored files', async () => {
    const { json } = await createClient();
    const orgId = json.organizationId;
    const keep = (
      await createClient({
        organization: { name: 'Pine Camp', peopleLimit: 3 },
        project: { name: 'Pine course' },
        contacts: [{ displayName: 'Sam Cole', email: 'sam@pine.example' }],
        approverIndex: 0,
      })
    ).json.organizationId;
    expect(keep).toBeTruthy();
    // a file stored for the client
    const f = await ctx.post(`/api/admin/clients/${orgId}/files/upload`, { name: 'Brief.pdf', size: 100, folder: 'from_owner' }, admin());
    const fj = (await f.json()) as any;
    const key = new URL(fj.uploadUrl).pathname.split('/up/')[1]!;
    ctx.storage.objects.set(key, new Uint8Array([0x25, 0x50, 0x44, 0x46, ...new Array(96).fill(0)]));
    await ctx.post(`/api/admin/files/${fj.documentId}/complete`, {}, admin());

    const summary = (await (await ctx.call(`/api/admin/clients/${orgId}/delete-summary`, { headers: admin() })).json()) as any;
    expect(summary).toMatchObject({ name: 'Harbor Health', people: 2, projects: 1, openProjects: 1, files: 1 });
    expect((await ctx.post(`/api/admin/clients/${orgId}/delete`, { name: 'Other', totpCode: '123456' }, admin())).status).toBe(409);
    expect((await ctx.post(`/api/admin/clients/${orgId}/delete`, { name: 'harbor health', totpCode: '000000' }, admin())).status).toBe(401);
    expect(ctx.storage.objects.has(key)).toBe(true);
    const done = await ctx.post(`/api/admin/clients/${orgId}/delete`, { name: 'harbor health', totpCode: '123456' }, admin());
    expect(done.status).toBe(200);
    expect(ctx.storage.objects.has(key)).toBe(false);
    // the audit tables still refuse changes to anyone else, and keep one line saying a client was deleted
    expect((await pg.query<{ n: number }>(`select count(*)::int as n from portal.activity_log where event = 'client_deleted' and organization_id is null`)).rows[0]!.n).toBe(1);
    await expect(pg.query(`delete from portal.activity_log where event = 'client_deleted'`)).rejects.toThrow(/append_only/);
    for (const t of ['organizations', 'people', 'projects', 'steps', 'documents']) {
      const col = t === 'organizations' ? 'id' : t === 'steps' ? 'id' : 'organization_id';
      if (t === 'steps') continue;
      const n = (await pg.query<{ n: number }>(`select count(*)::int as n from portal.${t} where ${col} = $1`, [orgId])).rows[0]!.n;
      expect(n).toBe(0);
    }
    expect((await pg.query<{ n: number }>(`select count(*)::int as n from portal.organizations where id = $1`, [keep])).rows[0]!.n).toBe(1);
    expect((await ctx.call(`/api/admin/clients/${orgId}`, { headers: admin() })).status).toBe(404);
  });

  it('starts a new project for a restored client, once, with the approver and steps', async () => {
    const { json } = await createClient();
    const orgId = json.organizationId;
    const page = (await client(orgId)) as any;
    const approver = page.people[0].id;
    const body = async () => ({
      project: { name: 'Second course' },
      approverPersonId: approver,
      links: { agreement: 'https://app.pandadoc.com/s/xyz', deposit_invoice: 'https://invoice.example/9', kickoff: 'https://cal.example/k' },
      steps: await defaultSteps(),
    });
    // an open project blocks a second one
    expect((await ctx.post(`/api/admin/clients/${orgId}/start-project`, await body(), admin())).status).toBe(409);
    await ctx.post(`/api/admin/projects/${json.projectId}/close`, {}, admin());
    await ctx.post(`/api/admin/clients/${orgId}/archive`, { archived: true }, admin());
    expect((await ctx.post(`/api/admin/clients/${orgId}/start-project`, await body(), admin())).status).toBe(409);
    await ctx.post(`/api/admin/clients/${orgId}/archive`, { archived: false }, admin());
    const bad = { ...(await body()), approverPersonId: '00000000-0000-4000-8000-0000000000aa' };
    expect((await ctx.post(`/api/admin/clients/${orgId}/start-project`, bad, admin())).status).toBe(400);
    const ok = await ctx.post(`/api/admin/clients/${orgId}/start-project`, await body(), admin());
    expect(ok.status).toBe(201);
    const open = (await pg.query<{ name: string; phase: string }>(`select name, phase from portal.projects where organization_id = $1 and phase <> 'closed'`, [orgId])).rows;
    expect(open).toEqual([{ name: 'Second course', phase: 'onboarding' }]);
    const steps = (await pg.query<{ n: number }>(`select count(*)::int as n from portal.steps s join portal.projects p on p.id = s.project_id where p.name = 'Second course'`)).rows[0]!.n;
    expect(steps).toBeGreaterThan(0);
  });

  it('adds, changes and removes a person on a record; removing the main contact promotes no one', async () => {
    const lead = await ctx.post('/api/admin/crm/leads', { organizationName: 'Pine Camp', contactName: 'Sam Cole' }, admin());
    expect(lead.status).toBe(201);
    const orgId = ((await lead.json()) as any).organizationId as string;
    expect((await ctx.post(`/api/admin/crm/contacts/${orgId}/people`, { name: 'Jo Lin', email: 'JO@pine.example' }, admin())).status).toBe(200);
    const rows = async () => (await pg.query<{ id: string; name: string; email: string | null; is_main: boolean }>(`select id, name, email, is_main from portal.crm_contacts where organization_id = $1 order by created_at`, [orgId])).rows;
    let list = await rows();
    expect(list.map((x) => [x.name, x.email, x.is_main])).toEqual([['Sam Cole', null, true], ['Jo Lin', 'jo@pine.example', false]]);
    expect((await ctx.post(`/api/admin/crm/contacts/${orgId}/people/${list[1]!.id}`, { name: 'Jo Lin-Park', email: 'jo@pine.example' }, admin())).status).toBe(200);
    expect((await ctx.post(`/api/admin/crm/contacts/${orgId}/people/${list[0]!.id}/remove`, {}, admin())).status).toBe(200);
    list = await rows();
    expect(list.map((x) => [x.name, x.is_main])).toEqual([['Jo Lin-Park', false]]);
    expect((await ctx.post(`/api/admin/crm/contacts/${orgId}/people/${list[0]!.id}/remove`, {}, admin())).status).toBe(200);
    expect((await ctx.post(`/api/admin/crm/contacts/${orgId}/people/${list[0]!.id}/remove`, {}, admin())).status).toBe(404);
  });

  it('will not reactivate someone who is already active', async () => {
    const { json } = await createClient();
    const lee = (await client(json.organizationId)).people[1];
    const r = await ctx.post(`/api/admin/people/${lee.id}/reactivate`, { totpCode: '123456' }, admin());
    expect(r.status).toBe(409);
    expect((await r.json()) as any).toEqual({ error: 'already_active' });
  });

  it('will not remove the named approver until another approver is chosen', async () => {
    const { json } = await createClient();
    const [dana, lee] = (await client(json.organizationId)).people;
    const refused = await ctx.post(`/api/admin/people/${dana.id}/remove`, { totpCode: '123456' }, admin());
    expect(refused.status).toBe(409);
    expect((await refused.json()) as any).toEqual({ error: 'is_approver' });

    const projectId = (await client(json.organizationId)).projects[0].id;
    const change = await ctx.post(`/api/admin/projects/${projectId}/approver`, { personId: lee.id, totpCode: '123456' }, admin());
    expect(change.status).toBe(200);
    expect((await client(json.organizationId)).projects[0].approverPersonId).toBe(lee.id);
    expect((await ctx.post(`/api/admin/people/${dana.id}/remove`, { totpCode: '123456' }, admin())).status).toBe(200);
  });

  it('refuses an approver from another client or without the authenticator code', async () => {
    const a = await createClient();
    const b = await createClient({
      organization: { name: 'Bayside' },
      contacts: [{ displayName: 'Ola', email: 'ola@bayside.example' }],
    });
    const projectA = (await client(a.json.organizationId)).projects[0].id;
    const ola = (await client(b.json.organizationId)).people[0];
    const cross = await ctx.post(`/api/admin/projects/${projectA}/approver`, { personId: ola.id, totpCode: '123456' }, admin());
    expect(cross.status).toBe(404);
    const noCode = await ctx.post(`/api/admin/projects/${projectA}/approver`, { personId: ola.id, totpCode: '999999' }, admin());
    expect(noCode.status).toBe(401);
  });

  it('changes the people limit with the authenticator code, never below the active people', async () => {
    const { json } = await createClient();
    const url = `/api/admin/clients/${json.organizationId}/people-limit`;
    expect((await ctx.post(url, { peopleLimit: 5, totpCode: '000000' }, admin())).status).toBe(401);
    expect((await ctx.post(url, { peopleLimit: 5, totpCode: '123456' }, admin())).status).toBe(200);
    const low = await ctx.post(url, { peopleLimit: 1, totpCode: '123456' }, admin());
    expect(low.status).toBe(409);
    expect((await low.json()) as any).toEqual({ error: 'limit_below_active' });
    const page = await client(json.organizationId);
    expect(page.organization.peopleLimit).toBe(5);
    const change = page.activity.find((a: any) => a.event === 'people_limit_changed');
    expect(change.details).toEqual({ from: 3, to: 5 });
  });
});

describe('private notes', () => {
  it('adds, edits and deletes notes, and never copies the text into the activity log', async () => {
    const { json } = await createClient();
    const add = await ctx.post(`/api/admin/clients/${json.organizationId}/notes`, { body: 'Prefers calls on Tuesdays' }, admin());
    expect(add.status).toBe(201);
    const { noteId } = (await add.json()) as any;
    expect((await ctx.send('PATCH', `/api/admin/notes/${noteId}`, { body: 'Prefers Tuesday calls' }, admin())).status).toBe(200);
    let page = await client(json.organizationId);
    expect(page.notes.map((n: any) => n.body)).toEqual(['Prefers Tuesday calls']);
    expect(JSON.stringify(page.activity)).not.toContain('Tuesday');

    expect((await ctx.send('DELETE', `/api/admin/notes/${noteId}`, {}, admin())).status).toBe(200);
    page = await client(json.organizationId);
    expect(page.notes).toEqual([]);
    expect((await ctx.send('DELETE', `/api/admin/notes/${noteId}`, {}, admin())).status).toBe(404);
  });
});

describe('default onboarding steps', () => {
  it('starts with the seven standard steps', async () => {
    const items = (await defaultSteps()) as any[];
    expect(items.map((i) => i.type)).toEqual([
      'info', 'info', 'external_link', 'external_link', 'upload_request', 'acknowledge', 'external_link',
    ]);
    expect(items.filter((i) => i.linkSlot).map((i) => i.linkSlot)).toEqual(['agreement', 'deposit_invoice', 'kickoff']);
  });

  it('also holds the optional intake form step: a link step, off by default, reminder Off', async () => {
    const res = await ctx.call('/api/admin/templates/default', { headers: admin() });
    const all = ((await res.json()) as any).items as any[];
    expect(all).toHaveLength(8);
    expect(all.at(-1)).toMatchObject({ type: 'external_link', title: 'Intake form (optional)', link: null, startsOff: true, reminderDaysBefore: null });
    expect(all.slice(0, 7).every((i) => !i.startsOff && i.reminderDaysBefore === 2)).toBe(true);
  });

  it('saves an edited list, used by the next client', async () => {
    const items = (await defaultSteps()) as any[];
    const edited = [...items.slice(0, 2), { type: 'acknowledge', forWhom: 'approver', title: 'Confirm the timeline', body: '' }];
    const put = await ctx.send('PUT', '/api/admin/templates/default', { items: edited }, admin());
    expect(put.status).toBe(200);
    const after = (await defaultSteps()) as any[];
    expect(after.map((i) => i.title)).toEqual([items[0].title, items[1].title, 'Confirm the timeline']);
    expect((await ctx.send('PUT', '/api/admin/templates/default', { items: [] }, admin())).status).toBe(400);
  });
});
