import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { beforeEach, describe, expect, it } from 'vitest';
import { setup } from './helpers';
import { freshDatabase, MIGRATIONS, PgDb } from './pgDb';

// Phase 3: steps and onboarding. Runs the real migrations on an in-memory
// Postgres and drives the API as the owner and as two separate clients.

const owner = 'owner@trts.example';
const ADMIN_ID = '00000000-0000-4000-8000-000000000001';
const admin = { Cookie: `trts_session=tok:user-${owner}:aal2` };
const as = (email: string) => ({ Cookie: `trts_session=tok:user-${email}:aal1` });

let pg: PGlite;
let ctx: ReturnType<typeof setup>;

beforeEach(async () => {
  pg = await freshDatabase();
  await pg.query(`insert into portal.admins (id, email) values ($1, $2)`, [ADMIN_ID, owner]);
  ctx = setup({ db: new PgDb(pg) });
  ctx.directory.admins.push({ id: ADMIN_ID, authUserId: `user-${owner}`, email: owner });
  ctx.auth.verifiedFactors.set(`user-${owner}`, 'factor-1');
});

const json = async (res: Response) => (await res.json()) as any;

async function defaultSteps() {
  return (await json(await ctx.call('/api/admin/templates/default', { headers: admin }))).items.filter((i: any) => !i.startsOff);
}

/** Add a client with the wizard, send the invitations, and let its people sign in. */
async function addClient(name: string, contacts: { displayName: string; email: string }[], extra: object = {}) {
  const res = await ctx.post(
    '/api/admin/clients',
    {
      organization: { name, peopleLimit: 3 },
      project: { name: `${name} course` },
      contacts,
      approverIndex: 0,
      links: {
        agreement: 'https://app.pandadoc.com/s/abc',
        deposit_invoice: 'https://invoice.example/123',
        kickoff: 'https://cal.example/kickoff',
      },
      steps: await defaultSteps(),
      send: true,
      ...extra,
    },
    admin,
  );
  expect(res.status).toBe(201);
  const created = await json(res);
  const page = await clientPage(created.organizationId);
  for (const p of page.people) {
    ctx.directory.people.push({
      id: p.id,
      organizationId: created.organizationId,
      authUserId: `user-${p.email}`,
      email: p.email,
      displayName: p.displayName,
    });
  }
  return { ...created, page };
}

async function clientPage(orgId: string) {
  return json(await ctx.call(`/api/admin/clients/${orgId}`, { headers: admin }));
}
async function stepsOf(orgId: string) {
  return (await clientPage(orgId)).projects[0].steps as any[];
}
const bySlot = (steps: any[], slot: string) => steps.find((s) => s.linkSlot === slot);
const byType = (steps: any[], type: string) => steps.find((s) => s.type === type);
const overview = async (email: string) => json(await ctx.call('/api/me/overview', { headers: as(email) }));
const clientSteps = async (email: string) => json(await ctx.call('/api/me/steps', { headers: as(email) }));
const patchStep = (id: string, b: object) => ctx.send('PATCH', `/api/admin/steps/${id}`, b, admin);

const harbor = [
  { displayName: 'Dana Reyes', email: 'dana@harbor.example' },
  { displayName: 'Lee Park', email: 'lee@harbor.example' },
];
const second = [{ displayName: 'Sam Ito', email: 'sam@second.example' }];

describe('a new client starts onboarding', () => {
  it('counts the welcome and proposal steps as done and waits for the deposit before the kickoff', async () => {
    const c = await addClient('Harbor Health', harbor);
    const steps = c.page.projects[0].steps;
    expect(steps.map((s: any) => s.state)).toEqual([
      'done', 'done', 'not_started', 'not_started', 'waiting_on_owner', 'not_started', 'locked',
    ]);
    expect(bySlot(steps, 'agreement')).toMatchObject({ signingProvider: 'pandadoc', linkSentAt: expect.any(String) });
    expect(bySlot(steps, 'kickoff').unlocksAfterStepId).toBe(bySlot(steps, 'deposit_invoice').id);
  });

  it('shows Home with the agreement as the next step and 2 of 7 done', async () => {
    await addClient('Harbor Health', harbor);
    const o = await overview('dana@harbor.example');
    expect(o.project).toEqual({
      name: 'Harbor Health course',
      phase: 'onboarding',
      organizationName: 'Harbor Health',
      isApprover: true,
    });
    expect(o.nextStep).toMatchObject({ title: 'Sign the Services Agreement', signingProvider: 'pandadoc', linkSlot: 'agreement' });
    expect(o.stepsDone).toBe(2);
    expect(o.stepsTotal).toBe(7);
    // the next step is on the card, not repeated in the list
    expect(o.waitingOnYou.map((s: any) => s.title)).toEqual([
      'Pay the deposit invoice (25%)', 'Review the course material',
    ]);
    expect(o.waitingOnOwner).toEqual([
      { id: expect.any(String), title: 'Upload your documents', type: 'upload_request', linkSlot: null },
    ]);
    expect(o.approverStep).toBeNull();
    expect(o.waitingOnApprover).toEqual([]);
    expect(o.contact).toEqual({ name: 'Robin Vale', title: 'Founder', email: 'hello@studio.example' });
    // the second person is not the approver
    expect((await overview('lee@harbor.example')).project.isApprover).toBe(false);
  });

  it('records the Documenso choice from the wizard', async () => {
    const c = await addClient('Harbor Health', harbor, { signingProvider: 'documenso' });
    expect(bySlot(c.page.projects[0].steps, 'agreement').signingProvider).toBe('documenso');
  });
});

describe('steps for the named approver on Home', () => {
  /** The default steps, with the agreement and the deposit for the approver only. */
  async function approverSteps() {
    return (await defaultSteps()).map((s: any) =>
      s.linkSlot === 'agreement' || s.linkSlot === 'deposit_invoice' ? { ...s, forWhom: 'approver' } : s,
    );
  }

  it('gives the approver the agreement and a teammate their own next step', async () => {
    await addClient('Harbor Health', harbor, { steps: await approverSteps() });

    const dana = await overview('dana@harbor.example');
    expect(dana.project.isApprover).toBe(true);
    expect(dana.nextStep).toMatchObject({ title: 'Sign the Services Agreement', linkSlot: 'agreement' });
    expect(dana.approverStep).toBeNull();
    expect(dana.waitingOnYou.map((s: any) => s.title)).toEqual([
      'Pay the deposit invoice (25%)', 'Review the course material',
    ]);
    expect(dana.waitingOnApprover).toEqual([]);

    const lee = await overview('lee@harbor.example');
    expect(lee.project.isApprover).toBe(false);
    expect(lee.nextStep).toMatchObject({ title: 'Review the course material', type: 'acknowledge' });
    // the card shows Lee's own step, so the approver's steps are only listed
    expect(lee.approverStep).toBeNull();
    expect(lee.waitingOnYou).toEqual([]);
    expect(lee.waitingOnApprover).toEqual([
      { id: expect.any(String), title: 'Sign the Services Agreement', type: 'external_link', linkSlot: 'agreement' },
      { id: expect.any(String), title: 'Pay the deposit invoice (25%)', type: 'external_link', linkSlot: 'deposit_invoice' },
    ]);
    expect(lee.stepsTotal).toBe(dana.stepsTotal);
  });

  it('shows the approver\'s step on a teammate\'s card once they have nothing of their own', async () => {
    const c = await addClient('Harbor Health', harbor, { steps: await approverSteps() });
    // the owner confirms the course review, Lee's last open step
    expect((await patchStep(byType(c.page.projects[0].steps, 'acknowledge').id, { status: 'done' })).status).toBe(200);

    const lee = await overview('lee@harbor.example');
    expect(lee.nextStep).toBeNull();
    expect(lee.approverStep).toMatchObject({ title: 'Sign the Services Agreement', linkSlot: 'agreement', state: 'not_started' });
    expect(lee.waitingOnApprover.map((s: any) => s.title)).toEqual(['Pay the deposit invoice (25%)']);
    expect(lee.waitingOnYou).toEqual([]);
  });

  it('never lists the card\'s step again', async () => {
    await addClient('Harbor Health', harbor, { steps: await approverSteps() });
    for (const email of ['dana@harbor.example', 'lee@harbor.example']) {
      const o = await overview(email);
      const listed = [...o.waitingOnYou, ...o.waitingOnApprover].map((s: any) => s.id);
      if (o.nextStep) expect(listed).not.toContain(o.nextStep.id);
      if (o.approverStep) expect(listed).not.toContain(o.approverStep.id);
    }
  });

  it('returns valid empty shapes with no steps and when onboarding is finished', async () => {
    // only an owner step: the client team sees no steps at all
    await addClient('Harbor Health', harbor, {
      steps: [{ type: 'info', forWhom: 'owner', title: 'Owner checklist', body: 'Private' }],
    });
    expect(await overview('lee@harbor.example')).toMatchObject({
      nextStep: null, approverStep: null, stepsDone: 0, stepsTotal: 0,
      waitingOnYou: [], waitingOnApprover: [], waitingOnOwner: [],
    });

    const d = await addClient('Second Test Co', second, { steps: await approverSteps() });
    for (const s of await stepsOf(d.organizationId)) {
      if (s.status === 'open') await patchStep(s.id, { status: s.type === 'upload_request' ? 'skipped' : 'done' });
    }
    expect(await overview('sam@second.example')).toMatchObject({
      nextStep: null, approverStep: null, stepsDone: 7, stepsTotal: 7,
      waitingOnYou: [], waitingOnApprover: [], waitingOnOwner: [],
    });
  });
});

describe('the client works through the steps', () => {
  it('opening an external link moves the step to Waiting on the owner, once', async () => {
    const c = await addClient('Harbor Health', harbor);
    const agreement = bySlot(c.page.projects[0].steps, 'agreement');
    const r = await ctx.post(`/api/me/steps/${agreement.id}/opened`, {}, as('lee@harbor.example'));
    expect(r.status).toBe(200);
    await ctx.post(`/api/me/steps/${agreement.id}/opened`, {}, as('dana@harbor.example'));

    const list = await clientSteps('dana@harbor.example');
    expect(list.steps.find((s: any) => s.id === agreement.id).state).toBe('waiting_on_owner');
    // the next step moves on to the deposit
    expect((await overview('dana@harbor.example')).nextStep.title).toBe('Pay the deposit invoice (25%)');
    const page = await clientPage(c.organizationId);
    expect(page.activity.filter((a: any) => a.event === 'step_link_opened')).toHaveLength(1);
  });

  it('the client cannot confirm the course review; the owner marks it done', async () => {
    const c = await addClient('Harbor Health', harbor);
    const review = byType(c.page.projects[0].steps, 'acknowledge');
    const r = await ctx.post(`/api/me/steps/${review.id}/acknowledge`, {}, as('lee@harbor.example'));
    expect(r.status).toBe(404);

    const client = (await clientSteps('dana@harbor.example')).steps.find((x: any) => x.id === review.id);
    expect(client).toMatchObject({ state: 'not_started' });

    const done = await patchStep(review.id, { status: 'done' });
    expect(done.status).toBe(200);
    const s = byType(await stepsOf(c.organizationId), 'acknowledge');
    expect(s).toMatchObject({ state: 'done', completedByOwner: true });
    const after = (await clientSteps('dana@harbor.example')).steps.find((x: any) => x.id === review.id);
    expect(after).toMatchObject({ state: 'done' });
  });
});

describe('the owner controls the steps', () => {
  it('marking the agreement done and the deposit paid unlocks the kickoff', async () => {
    const c = await addClient('Harbor Health', harbor);
    const steps = c.page.projects[0].steps;
    const kickoff = bySlot(steps, 'kickoff');

    // locked: the client cannot open it yet
    const early = await ctx.post(`/api/me/steps/${kickoff.id}/opened`, {}, as('dana@harbor.example'));
    expect(early.status).toBe(409);
    const locked = (await clientSteps('dana@harbor.example')).steps.find((s: any) => s.id === kickoff.id);
    expect(locked).toMatchObject({ state: 'locked', lockedBySlot: 'deposit_invoice', lockedByTitle: 'Pay the deposit invoice (25%)' });

    expect((await patchStep(bySlot(steps, 'agreement').id, { status: 'done' })).status).toBe(200);
    expect((await patchStep(bySlot(steps, 'deposit_invoice').id, { status: 'done' })).status).toBe(200);

    const after = await stepsOf(c.organizationId);
    expect(bySlot(after, 'agreement')).toMatchObject({ state: 'done', completedByOwner: true, completedByName: null });
    expect(bySlot(after, 'kickoff').state).toBe('not_started');
    expect((await overview('dana@harbor.example')).stepsDone).toBe(4);
    const events = (await clientPage(c.organizationId)).activity.map((a: any) => a.event);
    expect(events.filter((e: string) => e === 'step_done')).toHaveLength(2);
  });

  it('skips and reopens a step; info steps cannot be changed', async () => {
    const c = await addClient('Harbor Health', harbor);
    const steps = c.page.projects[0].steps;
    const review = byType(steps, 'acknowledge');
    await patchStep(review.id, { status: 'skipped' });
    expect(byType(await stepsOf(c.organizationId), 'acknowledge').state).toBe('skipped');
    await patchStep(review.id, { status: 'open' });
    expect(byType(await stepsOf(c.organizationId), 'acknowledge').state).toBe('not_started');

    const info = await patchStep(steps[0].id, { status: 'skipped' });
    expect(info.status).toBe(400);
    expect(await json(info)).toEqual({ error: 'info_step' });
  });

  it('edits a link; the agreement needs its signing tool, other steps refuse one', async () => {
    const c = await addClient('Harbor Health', harbor, { links: {} });
    const steps = c.page.projects[0].steps;
    const agreement = bySlot(steps, 'agreement');
    expect(agreement).toMatchObject({ link: null, signingProvider: null, state: 'waiting_on_owner' });

    const missing = await patchStep(agreement.id, { link: 'https://app.documenso.example/sign/1' });
    expect(await json(missing)).toEqual({ error: 'provider_required' });
    const ok = await patchStep(agreement.id, { link: 'https://app.documenso.example/sign/1', signingProvider: 'documenso' });
    expect(ok.status).toBe(200);
    expect(bySlot(await stepsOf(c.organizationId), 'agreement')).toMatchObject({
      link: 'https://app.documenso.example/sign/1',
      signingProvider: 'documenso',
      state: 'not_started',
    });

    const wrong = await patchStep(bySlot(steps, 'kickoff').id, { link: 'https://cal.example/x', signingProvider: 'pandadoc' });
    expect(await json(wrong)).toEqual({ error: 'provider_only_agreement' });
    const insecure = await patchStep(agreement.id, { link: 'http://insecure.example' });
    expect(await json(insecure)).toEqual({ error: 'invalid_input', field: 'link' });
    const nothing = await patchStep(agreement.id, {});
    expect(nothing.status).toBe(400);
  });

  it('a new link resets "Waiting on the owner" back to Not started', async () => {
    const c = await addClient('Harbor Health', harbor);
    const deposit = bySlot(c.page.projects[0].steps, 'deposit_invoice');
    await ctx.post(`/api/me/steps/${deposit.id}/opened`, {}, as('dana@harbor.example'));
    expect(bySlot(await stepsOf(c.organizationId), 'deposit_invoice').state).toBe('waiting_on_owner');
    await patchStep(deposit.id, { link: 'https://invoice.example/456' });
    expect(bySlot(await stepsOf(c.organizationId), 'deposit_invoice').state).toBe('not_started');
  });
});

describe('document requests', () => {
  it('lists items, marks them Received, and finishes the step when all are in', async () => {
    const c = await addClient('Harbor Health', harbor);
    const upload = byType(c.page.projects[0].steps, 'upload_request');
    const saved = await ctx.send(
      'PUT',
      `/api/admin/steps/${upload.id}/upload-items`,
      { items: [{ label: 'Current slide deck' }, { label: 'Brand guide' }] },
      admin,
    );
    expect(saved.status).toBe(200);
    const items = (await json(saved)).items;
    expect(items.map((i: any) => [i.label, i.status])).toEqual([
      ['Current slide deck', 'still_needed'],
      ['Brand guide', 'still_needed'],
    ]);
    expect(byType(await stepsOf(c.organizationId), 'upload_request').state).toBe('not_started');

    await ctx.post(`/api/admin/upload-items/${items[0].id}/received`, {}, admin);
    const half = (await clientSteps('lee@harbor.example')).steps.find((s: any) => s.id === upload.id);
    expect(half.state).toBe('in_progress');
    expect(half.items.map((i: any) => i.status)).toEqual(['received', 'still_needed']);

    // rename keeps Received; reorder works
    const renamed = await ctx.send(
      'PUT',
      `/api/admin/steps/${upload.id}/upload-items`,
      { items: [{ id: items[1].id, label: 'Brand guidelines' }, { id: items[0].id, label: 'Slide deck' }] },
      admin,
    );
    expect((await json(renamed)).items.map((i: any) => [i.label, i.status])).toEqual([
      ['Brand guidelines', 'still_needed'],
      ['Slide deck', 'received'],
    ]);

    await ctx.post(`/api/admin/upload-items/${items[1].id}/received`, {}, admin);
    expect(byType(await stepsOf(c.organizationId), 'upload_request')).toMatchObject({ state: 'done', completedByOwner: true });

    // asking for one more document opens the step again
    await ctx.send(
      'PUT',
      `/api/admin/steps/${upload.id}/upload-items`,
      { items: [{ id: items[1].id, label: 'Brand guidelines' }, { id: items[0].id, label: 'Slide deck' }, { label: 'Logo' }] },
      admin,
    );
    expect(byType(await stepsOf(c.organizationId), 'upload_request').state).toBe('in_progress');

    // removing it again (and undoing a Received) behaves the same way
    await ctx.post(`/api/admin/upload-items/${items[0].id}/received`, { received: false }, admin);
    const after = byType(await stepsOf(c.organizationId), 'upload_request');
    expect(after.items.map((i: any) => i.status)).toEqual(['received', 'still_needed', 'still_needed']);
  });

  it('refuses items on a step that is not a document request, and an item id from another step', async () => {
    const a = await addClient('Harbor Health', harbor);
    const b = await addClient('Second Test Co', second);
    const wrong = await ctx.send(
      'PUT',
      `/api/admin/steps/${bySlot(a.page.projects[0].steps, 'agreement').id}/upload-items`,
      { items: [{ label: 'X' }] },
      admin,
    );
    expect(await json(wrong)).toEqual({ error: 'wrong_step_type' });

    const aUpload = byType(a.page.projects[0].steps, 'upload_request');
    const bUpload = byType(b.page.projects[0].steps, 'upload_request');
    const aItems = (await json(await ctx.send('PUT', `/api/admin/steps/${aUpload.id}/upload-items`, { items: [{ label: 'Deck' }] }, admin))).items;
    const cross = await ctx.send(
      'PUT',
      `/api/admin/steps/${bUpload.id}/upload-items`,
      { items: [{ id: aItems[0].id, label: 'Stolen' }] },
      admin,
    );
    expect(cross.status).toBe(404);
    expect(byType(await stepsOf(a.organizationId), 'upload_request').items[0].label).toBe('Deck');
  });
});

describe('signing counter', () => {
  const counter = async (orgId: string) =>
    json(await ctx.call(`/api/admin/clients/${orgId}/signing-counter`, { headers: admin }));

  it('counts agreements sent this month per tool and suggests Documenso after 5 PandaDoc sends', async () => {
    const c = await addClient('Harbor Health', harbor);
    let r = await counter(c.organizationId);
    expect(r.providers).toEqual([
      { provider: 'pandadoc', used: 1, limit: 5 },
      { provider: 'documenso', used: 0, limit: 5 },
    ]);
    expect(r.suggested).toBe('pandadoc');

    for (let i = 0; i < 4; i++) {
      await addClient(`Client ${i}`, [{ displayName: `P${i}`, email: `p${i}@c${i}.example` }]);
    }
    r = await counter(c.organizationId);
    expect(r.providers[0].used).toBe(5);
    expect(r.suggested).toBe('documenso');
    // the same numbers for the Add client wizard, before a client exists
    expect(await json(await ctx.call('/api/admin/signing-counter', { headers: admin }))).toEqual(r);

    // saving the same link again does not count twice
    const agreement = bySlot(c.page.projects[0].steps, 'agreement');
    await patchStep(agreement.id, { link: agreement.link, signingProvider: 'pandadoc' });
    expect((await counter(c.organizationId)).providers[0].used).toBe(5);
  });

  it('starts again in a new month (US Eastern)', async () => {
    const c = await addClient('Harbor Health', harbor);
    // 2026-12-01 03:00 UTC is still November 30 in New York
    ctx.advance(Date.parse('2026-12-01T03:00:00Z') - Date.parse('2026-11-12T15:00:00Z'));
    expect((await counter(c.organizationId)).providers[0].used).toBe(1);
    ctx.advance(3 * 3600_000);
    expect((await counter(c.organizationId)).providers[0].used).toBe(0);
  });

  it('answers 404 for an unknown client', async () => {
    const r = await ctx.call('/api/admin/clients/00000000-0000-4000-8000-0000000000aa/signing-counter', { headers: admin });
    expect(r.status).toBe(404);
  });
});

describe('two clients never see each other (real step data)', () => {
  it('lists only the person\'s own steps and refuses another client\'s step ids', async () => {
    const a = await addClient('Harbor Health', harbor);
    const b = await addClient('Second Test Co', second);
    const aSteps = a.page.projects[0].steps;
    const bSteps = b.page.projects[0].steps;

    const bList = await clientSteps('sam@second.example');
    expect(bList.steps.map((s: any) => s.id).sort()).toEqual(bSteps.map((s: any) => s.id).sort());
    expect(bList.steps.some((s: any) => aSteps.some((x: any) => x.id === s.id))).toBe(false);
    expect((await overview('sam@second.example')).project.organizationName).toBe('Second Test Co');

    const review = byType(aSteps, 'acknowledge');
    const ack = await ctx.post(`/api/me/steps/${review.id}/acknowledge`, {}, as('sam@second.example'));
    expect(ack.status).toBe(404);
    const open = await ctx.post(`/api/me/steps/${bySlot(aSteps, 'agreement').id}/opened`, {}, as('sam@second.example'));
    expect(open.status).toBe(404);
    expect(byType(await stepsOf(a.organizationId), 'acknowledge').state).toBe('not_started');
    expect(bySlot(await stepsOf(a.organizationId), 'agreement').clientOpenedAt).toBeNull();
  });

  it('never shows the owner\'s own steps to clients', async () => {
    const steps = [...(await defaultSteps()), { type: 'info', forWhom: 'owner', title: 'Owner checklist', body: 'Private' }];
    await addClient('Harbor Health', harbor, { steps });
    const list = await clientSteps('dana@harbor.example');
    expect(list.steps.map((s: any) => s.title)).not.toContain('Owner checklist');
    expect((await overview('dana@harbor.example')).stepsTotal).toBe(7);
  });

  it('a removed person loses access on the next request', async () => {
    await addClient('Harbor Health', harbor);
    ctx.directory.inactive.add(ctx.directory.people.find((p) => p.email === 'lee@harbor.example')!.id);
    expect((await ctx.call('/api/me/steps', { headers: as('lee@harbor.example') })).status).toBe(403);
  });

  it('a person whose database record is inactive gets no project, even with a session', async () => {
    await addClient('Harbor Health', harbor);
    await pg.query(`update portal.people set active = false where email = 'lee@harbor.example'`);
    const o = await overview('lee@harbor.example');
    expect(o).toMatchObject({ project: null, nextStep: null, stepsDone: 0, stepsTotal: 0 });
    expect((await clientSteps('lee@harbor.example')).steps).toEqual([]);
  });
});

describe('who can call the new routes', () => {
  it('clients get 403 on the step controls; admins get 403 on the client screens', async () => {
    const c = await addClient('Harbor Health', harbor);
    const step = bySlot(c.page.projects[0].steps, 'agreement');
    const dana = as('dana@harbor.example');
    expect((await ctx.send('PATCH', `/api/admin/steps/${step.id}`, { status: 'done' }, dana)).status).toBe(403);
    expect((await ctx.send('PUT', `/api/admin/steps/${step.id}/upload-items`, { items: [] }, dana)).status).toBe(403);
    expect((await ctx.post(`/api/admin/upload-items/${step.id}/received`, {}, dana)).status).toBe(403);
    expect((await ctx.post(`/api/admin/projects/${c.projectId}/phase`, { to: 'project' }, dana)).status).toBe(403);
    expect((await ctx.call(`/api/admin/clients/${c.organizationId}/signing-counter`, { headers: dana })).status).toBe(403);
    expect((await ctx.call('/api/admin/signing-counter', { headers: dana })).status).toBe(403);

    expect((await ctx.call('/api/me/overview', { headers: admin })).status).toBe(403);
    expect((await ctx.call('/api/me/steps', { headers: admin })).status).toBe(403);
    // GET /api/me itself still answers the admin
    expect((await ctx.call('/api/me', { headers: admin })).status).toBe(200);
    // and the step controls need the authenticator step
    const aal1 = { Cookie: `trts_session=tok:user-${owner}:aal1` };
    expect((await ctx.send('PATCH', `/api/admin/steps/${step.id}`, { status: 'done' }, aal1)).status).toBe(403);
  });

  it('refuses malformed ids', async () => {
    await addClient('Harbor Health', harbor);
    const r = await ctx.post('/api/me/steps/not-an-id/opened', {}, as('dana@harbor.example'));
    expect(await json(r)).toEqual({ error: 'invalid_input', field: 'id' });
  });
});

describe('moving to the Project phase', () => {
  it('is refused while a step is open, and allowed once all are done or skipped', async () => {
    const c = await addClient('Harbor Health', harbor);
    const early = await ctx.post(`/api/admin/projects/${c.projectId}/phase`, { to: 'project' }, admin);
    expect(early.status).toBe(409);
    expect(await json(early)).toEqual({ error: 'steps_open' });

    for (const s of await stepsOf(c.organizationId)) {
      if (s.status === 'open') await patchStep(s.id, { status: s.type === 'upload_request' ? 'skipped' : 'done' });
    }
    const o = await overview('dana@harbor.example');
    expect(o.nextStep).toBeNull();
    expect(o.stepsDone).toBe(7);

    const move = await ctx.post(`/api/admin/projects/${c.projectId}/phase`, { to: 'project' }, admin);
    expect(move.status).toBe(200);
    expect((await clientPage(c.organizationId)).projects[0].phase).toBe('project');
    expect((await overview('dana@harbor.example')).project.phase).toBe('project');
    const again = await ctx.post(`/api/admin/projects/${c.projectId}/phase`, { to: 'project' }, admin);
    expect(await json(again)).toEqual({ error: 'wrong_phase' });
  });
});

describe('all clients list', () => {
  it('says who has the ball and puts overdue clients first', async () => {
    const a = await addClient('Harbor Health', harbor);
    const b = await addClient('Second Test Co', second);
    let list = (await json(await ctx.call('/api/admin/clients', { headers: admin }))).clients;
    expect(list.map((x: any) => x.waitingOn)).toEqual(['client', 'client']);

    // Second Test Co has an overdue step: it goes to the top
    await pg.query(
      `update portal.steps set due_at = '2026-11-01T00:00:00Z'
        where project_id = $1 and link_slot = 'deposit_invoice'`,
      [b.projectId],
    );
    // make Harbor the one waiting longest otherwise
    await pg.query(`update portal.organizations set updated_at = '2026-01-01' where id = $1`, [a.organizationId]);
    list = (await json(await ctx.call('/api/admin/clients', { headers: admin }))).clients;
    expect(list[0]).toMatchObject({ name: 'Second Test Co', overdueSteps: 1 });

    // once every client step is waiting on the owner, the ball is with the owner
    for (const s of await stepsOf(a.organizationId)) {
      if (s.type === 'external_link' && s.state === 'not_started') {
        await ctx.post(`/api/me/steps/${s.id}/opened`, {}, as('dana@harbor.example'));
      }
    }
    await patchStep(byType(await stepsOf(a.organizationId), 'acknowledge').id, { status: 'done' });
    list = (await json(await ctx.call('/api/admin/clients', { headers: admin }))).clients;
    expect(list.find((x: any) => x.name === 'Harbor Health').waitingOn).toBe('owner');
  });
});

describe('migration 0005 on a database with Phase 2 clients', () => {
  it('marks info steps done, links the kickoff to the deposit and records PandaDoc for old agreement links', async () => {
    const db = new PGlite();
    const sql = (n: string) => readFileSync(new URL(`../supabase/migrations/${n}`, import.meta.url), 'utf8');
    for (const m of MIGRATIONS.filter((m) => m < '0005')) await db.exec(sql(m));
    const created = await db.query<{ r: any }>(`select portal.admin_create_client($1::jsonb) as r`, [
      JSON.stringify({
        organization: { name: 'Old Client' },
        project: { name: 'Old course' },
        contacts: [{ displayName: 'Ana', email: 'ana@old.example' }],
        approverIndex: 0,
        steps: [
          { type: 'info', title: 'Your proposal', body: 'The proposal you approved, to view or download at any time.' },
          { type: 'external_link', title: 'Sign', link: 'https://app.pandadoc.com/s/1', linkSlot: 'agreement' },
          { type: 'external_link', title: 'Pay', link: 'https://invoice.example/1', linkSlot: 'deposit_invoice' },
          { type: 'external_link', title: 'Book', linkSlot: 'kickoff' },
        ],
      }),
    ]);
    await db.exec(sql('0005_onboarding_steps.sql'));
    const r = await db.query<any>(
      `select type, link_slot, status, signing_provider, body, unlocks_after_step_id,
              (select d.id from portal.steps d where d.project_id = s.project_id and d.link_slot = 'deposit_invoice') as deposit
         from portal.steps s where project_id = $1 order by sort_order`,
      [created.rows[0]!.r.projectId],
    );
    expect(r.rows.map((x) => x.status)).toEqual(['done', 'open', 'open', 'open']);
    expect(r.rows[0].body).toContain('once Saige adds it');
    expect(r.rows[1].signing_provider).toBe('pandadoc');
    expect(r.rows[3].unlocks_after_step_id).toBe(r.rows[3].deposit);
    const tpl = await db.query<any>(`select body from portal.step_template_items where link_slot = 'agreement'`);
    expect(tpl.rows[0].body).toContain('in the signing tool');
  });

  it('keeps every portal function and table out of reach of anyone but the API', async () => {
    const r = await pg.query<{ n: number }>(
      `select count(*)::int as n from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'portal' and has_function_privilege('public', p.oid, 'execute')`,
    );
    expect(r.rows[0]!.n).toBe(0);
    const rls = await pg.query<{ relrowsecurity: boolean }>(
      `select relrowsecurity from pg_class where oid = 'portal.upload_request_items'::regclass`,
    );
    expect(rls.rows[0]!.relrowsecurity).toBe(true);
  });
});
