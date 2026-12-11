import { Hono } from 'hono';
import type { AppEnv } from '../app';
import { requireAal2, requireAdmin, requireOwner } from '../middleware';
import { body, handle, nowIso, pathId, send, type Ctx } from '../lib/http';
import * as api from '../contract';
import { invite, type InviteTarget } from './adminConsole';

// CRM Phase 1: leads, contacts, deals and the pipeline.
// Every route: signed-in staff AND authenticator step done (aal2). Reads are for
// the owner and the assistant; every change is owner-only, checked here and
// again inside the database function (CRM plan 3.4).

export const crmRoutes = new Hono<AppEnv>();
crmRoutes.use('*', requireAdmin, requireAal2);

const adminId = (c: Ctx) => c.get('admin')!.id;

/**
 * The portal stage of every client, by organization id: the same rows the
 * client list reads (phase, who has the ball, open steps), so the sales side of
 * the hub shows exactly what the client sees in their portal. No copy is kept.
 */
async function portalStages(c: Ctx): Promise<Map<string, api.PortalStage>> {
  const rows = await c.get('deps').db.rpc<(api.PortalStage & { id: string })[]>('admin_list_clients', { now: nowIso(c) });
  return new Map(rows.map((r) => [r.id, {
    status: r.status, phase: r.phase, waitingOn: r.waitingOn, openSteps: r.openSteps, overdueSteps: r.overdueSteps,
  }]));
}

const withStage = <T extends { organizationId: string; lifecycle: string }>(rows: T[], stages: Map<string, api.PortalStage>) =>
  rows.map((r) => ({ ...r, portalStage: r.lifecycle === 'lead' ? null : stages.get(r.organizationId) ?? null }));

crmRoutes.get(
  '/board',
  handle(async (c) => {
    const [cards, stages] = await Promise.all([
      c.get('deps').db.rpc<{ organizationId: string; lifecycle: string }[]>('crm_board', {}),
      portalStages(c),
    ]);
    return send(c, api.crmBoardResponse, { cards: withStage(cards, stages) });
  }),
);

crmRoutes.get(
  '/contacts',
  handle(async (c) => {
    const [contacts, stages] = await Promise.all([
      c.get('deps').db.rpc<{ organizationId: string; lifecycle: string }[]>('crm_list_contacts', {}),
      portalStages(c),
    ]);
    return send(c, api.crmContactsResponse, { contacts: withStage(contacts, stages) });
  }),
);

crmRoutes.get(
  '/contacts/:id',
  handle(async (c) => {
    const record = await c.get('deps').db.rpc('crm_get_contact', { organizationId: pathId(c) });
    if (!record) return c.json({ error: 'not_found' }, 404);
    return send(c, api.crmRecordResponse, record);
  }),
);

crmRoutes.post(
  '/leads',
  requireOwner,
  handle(async (c) => {
    const b = await body(c, api.createLeadRequest);
    const result = await c.get('deps').db.rpc('crm_create_lead', { adminId: adminId(c), ...b });
    return send(c, api.createLeadResponse, result, (result as { created?: boolean }).created === false ? 200 : 201);
  }),
);

// Contacts import (0061): check (dry run), import, list, undo. Owner only, except the list.
crmRoutes.post(
  '/imports',
  requireOwner,
  handle(async (c) => {
    const b = await body(c, api.importContactsRequest);
    const result = await c.get('deps').db.rpc('crm_import_contacts', { adminId: adminId(c), ...b });
    return send(c, api.importContactsResponse, result, b.dryRun ? 200 : 201);
  }),
);
crmRoutes.get(
  '/imports',
  handle(async (c) => send(c, api.importBatchesResponse, await c.get('deps').db.rpc('crm_list_imports', { now: nowIso(c) }))),
);
crmRoutes.post(
  '/imports/:id/undo',
  requireOwner,
  handle(async (c) =>
    send(c, api.undoImportResponse, await c.get('deps').db.rpc('crm_undo_import', { adminId: adminId(c), batchId: pathId(c), now: nowIso(c) }))),
);

// Pipeline intake and limits (0062): settings, add contacts to the board, quiet leads, batch stage move.
crmRoutes.get(
  '/pipeline-settings',
  handle(async (c) => send(c, api.pipelineSettingsResponse, await c.get('deps').db.rpc('crm_pipeline_settings', {}))),
);
crmRoutes.post(
  '/pipeline/add',
  requireOwner,
  handle(async (c) => {
    const b = await body(c, api.addToPipelineRequest);
    return send(c, api.addToPipelineResponse, await c.get('deps').db.rpc('crm_add_to_pipeline', { adminId: adminId(c), ...b, now: nowIso(c) }));
  }),
);
crmRoutes.get(
  '/quiet-leads',
  handle(async (c) => send(c, api.quietLeadsResponse, { leads: await c.get('deps').db.rpc('crm_quiet_leads', { now: nowIso(c) }) })),
);
crmRoutes.post(
  '/pipeline/move',
  requireOwner,
  handle(async (c) => {
    const b = await body(c, api.moveStagesRequest);
    return send(c, api.moveStagesResponse, await c.get('deps').db.rpc('crm_move_stages', { adminId: adminId(c), ...b, now: nowIso(c) }));
  }),
);

// Today's few (0065): up to 5 suggestions a day, added only by the owner's click.
crmRoutes.get(
  '/todays-few',
  handle(async (c) => send(c, api.todaysFewResponse, await c.get('deps').db.rpc('crm_todays_few', { now: nowIso(c) }))),
);
crmRoutes.post(
  '/todays-few/add',
  requireOwner,
  handle(async (c) => {
    const b = await body(c, api.addTodaysFewRequest);
    return send(c, api.addToPipelineResponse, await c.get('deps').db.rpc('crm_add_todays_few', { adminId: adminId(c), ...b, now: nowIso(c) }));
  }),
);
crmRoutes.post(
  '/deals/:id/stage',
  requireOwner,
  handle(async (c) => {
    const b = await body(c, api.moveStageRequest);
    await c.get('deps').db.rpc('crm_move_stage', { adminId: adminId(c), dealId: pathId(c), stage: b.stage, lostReason: b.lostReason, now: nowIso(c) });
    return send(c, api.okResponse, { ok: true });
  }),
);

crmRoutes.post(
  '/contacts/:id/rfp',
  requireOwner,
  handle(async (c) => {
    const b = await body(c, api.setRfpRequest);
    return send(c, api.setRfpResponse, await c.get('deps').db.rpc('crm_set_rfp', { adminId: adminId(c), organizationId: pathId(c), value: b.value, now: nowIso(c) }));
  }),
);

crmRoutes.post(
  '/deals/:id/proposal-sent',
  requireOwner,
  handle(async (c) => {
    const b = await body(c, api.proposalSentRequest);
    const r = await c.get('deps').db.rpc<{ proposalSentAt: string | null }>('crm_mark_proposal_sent', { adminId: adminId(c), dealId: pathId(c), sent: b.sent, now: nowIso(c) });
    return send(c, api.proposalSentResponse, r);
  }),
);

crmRoutes.post(
  '/deals/:id/proposal',
  requireOwner,
  handle(async (c) => {
    const b = await body(c, api.setProposalRequest);
    const r = await c.get('deps').db.rpc('crm_set_proposal', { adminId: adminId(c), dealId: pathId(c), value: b.value, url: b.url });
    return send(c, api.setProposalResponse, r);
  }),
);

crmRoutes.get(
  '/revenue',
  handle(async (c) => send(c, api.crmRevenueResponse, await c.get('deps').db.rpc('crm_revenue', { now: nowIso(c) }))),
);

crmRoutes.post(
  '/deals/:id/follow-up',
  requireOwner,
  handle(async (c) => {
    const b = await body(c, api.setFollowUpRequest);
    await c.get('deps').db.rpc('crm_set_follow_up', { adminId: adminId(c), dealId: pathId(c), ...b });
    return send(c, api.okResponse, { ok: true });
  }),
);

crmRoutes.post(
  '/contacts/:id/notes',
  requireOwner,
  handle(async (c) => {
    const b = await body(c, api.addCrmNoteRequest);
    await c.get('deps').db.rpc('crm_add_note', { adminId: adminId(c), organizationId: pathId(c), body: b.body });
    return send(c, api.okResponse, { ok: true });
  }),
);

// Edit the record's name, source and origin. Owner only. Stage, category and follow-up have their own routes.
crmRoutes.post(
  '/contacts/:id/organization',
  requireOwner,
  handle(async (c) => {
    const b = await body(c, api.updateOrganizationRequest);
    await c.get('deps').db.rpc('crm_update_organization', { adminId: adminId(c), organizationId: pathId(c), ...b });
    return send(c, api.okResponse, { ok: true });
  }),
);

// Dismiss the "Possible duplicate" label. Owner only.
crmRoutes.post(
  '/contacts/:id/dismiss-duplicate',
  requireOwner,
  handle(async (c) => {
    await c.get('deps').db.rpc('crm_clear_possible_duplicate', { adminId: adminId(c), organizationId: pathId(c) });
    return send(c, api.okResponse, { ok: true });
  }),
);

// Possible duplicates for a name and emails being typed in. Owner only, like the other writes under /crm.
crmRoutes.post(
  '/duplicates',
  requireOwner,
  handle(async (c) => {
    const b = await body(c, api.duplicatesRequest);
    const matches = await c.get('deps').db.rpc<unknown[]>('crm_find_duplicates', b);
    return send(c, api.duplicatesResponse, { matches });
  }),
);

// Merge another record into this one. Owner only. The emptied record is removed.
crmRoutes.post(
  '/contacts/:id/merge',
  requireOwner,
  handle(async (c) => {
    const b = await body(c, api.mergeOrganizationsRequest);
    const r = await c.get('deps').db.rpc<{ ok: boolean; organizationId: string }>('crm_merge_organizations', {
      adminId: adminId(c), keepId: pathId(c), mergeId: b.mergeId,
    });
    return send(c, api.mergeOrganizationsResponse, r, 200);
  }),
);

// People on a record. Owner only; they stay notes-only until invited to the portal.
crmRoutes.post(
  '/contacts/:id/people',
  requireOwner,
  handle(async (c) => {
    const b = await body(c, api.crmContactPersonRequest);
    await c.get('deps').db.rpc('crm_add_contact', { adminId: adminId(c), organizationId: pathId(c), ...b });
    return send(c, api.okResponse, { ok: true });
  }),
);
crmRoutes.post(
  '/contacts/:id/people/:personId',
  requireOwner,
  handle(async (c) => {
    const b = await body(c, api.crmContactPersonRequest);
    await c.get('deps').db.rpc('crm_update_contact', {
      adminId: adminId(c), organizationId: pathId(c), contactId: api.id.parse(c.req.param('personId')), ...b,
    });
    return send(c, api.okResponse, { ok: true });
  }),
);
// Edit a portal person from the Client portal tab: name, and their sales contact details.
crmRoutes.post(
  '/contacts/:id/portal-people/:personId',
  requireOwner,
  handle(async (c) => {
    const b = await body(c, api.crmPortalPersonRequest);
    await c.get('deps').db.rpc('crm_edit_portal_person', {
      adminId: adminId(c), organizationId: pathId(c), personId: api.id.parse(c.req.param('personId')), ...b,
    });
    return send(c, api.okResponse, { ok: true });
  }),
);
crmRoutes.post(
  '/contacts/:id/people/:personId/remove',
  requireOwner,
  handle(async (c) => {
    await c.get('deps').db.rpc('crm_remove_contact', {
      adminId: adminId(c), organizationId: pathId(c), contactId: api.id.parse(c.req.param('personId')),
    });
    return send(c, api.okResponse, { ok: true });
  }),
);

/**
 * Invite to portal: a lead becomes a client. Creates the people, project and
 * onboarding steps, marks the deal Won, and (with send: true) sends the welcome
 * emails. Same body as Add client; the lead's organization is reused.
 */
crmRoutes.post(
  '/contacts/:id/invite',
  requireOwner,
  handle(async (c) => {
    const b = await body(c, api.inviteLeadRequest);
    if (b.contacts.length > b.organization.peopleLimit) return c.json({ error: 'people_limit' }, 409);
    const steps = b.steps.map((s) => ({
      ...s,
      link: s.link ?? (s.linkSlot ? (b.links[s.linkSlot] ?? null) : null),
      signingProvider: s.linkSlot === 'agreement' ? b.signingProvider : null,
    }));
    const { db, mailer } = c.get('deps');
    const created = await db.rpc<{ organizationId: string; projectId: string }>('crm_invite_lead', {
      adminId: adminId(c),
      organizationId: pathId(c),
      organization: b.organization,
      project: b.project,
      contacts: b.contacts,
      approverIndex: b.approverIndex,
      steps,
      now: nowIso(c),
    });
    const r = api.createClientResponse;
    if (!b.send) return send(c, r, { ...created, status: 'draft' }, 201);
    if (!mailer) return send(c, r, { ...created, status: 'draft', invitationError: 'email_not_configured' }, 201);
    const targets = await db.rpc<InviteTarget[]>('admin_invite_targets', { organizationId: created.organizationId });
    const invitations = await invite(c, targets);
    return send(c, r, { ...created, status: 'active', invitations }, 201);
  }),
);

crmRoutes.get(
  '/today',
  handle(async (c) => {
    const r = await c.get('deps').db.rpc('crm_today', { now: nowIso(c) });
    return send(c, api.crmTodayResponse, r);
  }),
);

crmRoutes.post(
  '/tasks',
  requireOwner,
  handle(async (c) => {
    const b = await body(c, api.addTaskRequest);
    const r = await c.get('deps').db.rpc('crm_add_task', { adminId: adminId(c), ...b });
    return send(c, api.addTaskResponse, r, 201);
  }),
);

crmRoutes.post(
  '/tasks/:id/done',
  requireOwner,
  handle(async (c) => {
    const b = await body(c, api.setTaskDoneRequest);
    await c.get('deps').db.rpc('crm_set_task_done', { adminId: adminId(c), taskId: pathId(c), done: b.done, now: nowIso(c) });
    return send(c, api.okResponse, { ok: true });
  }),
);

crmRoutes.get(
  '/funnel',
  handle(async (c) => {
    // Optional ?year=2026&month=12 (a deal counts in the month it was created). Neither means everything.
    const num = (k: string, lo: number, hi: number) => {
      const v = c.req.query(k);
      if (v === undefined || v === '') return null;
      const n = Number(v);
      return Number.isInteger(n) && n >= lo && n <= hi ? n : undefined;
    };
    const year = num('year', 2000, 2100);
    const month = num('month', 1, 12);
    if (year === undefined || month === undefined) return c.json({ error: 'invalid_input' }, 400);
    const r = await c.get('deps').db.rpc('crm_funnel', { year, month });
    return send(c, api.crmFunnelResponse, r);
  }),
);

/** "LinkedIn post: accessibility!" becomes "linkedin-post-accessibility". */
export function slugify(label: string): string {
  return label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
    .replace(/-+$/g, '');
}

crmRoutes.post(
  '/links',
  requireOwner,
  handle(async (c) => {
    const b = await body(c, api.addLinkRequest);
    const slug = slugify(b.label);
    if (!slug) return c.json({ error: 'invalid_input', field: 'label' }, 400);
    const r = await c.get('deps').db.rpc<{ id: string }>('crm_add_link', { adminId: adminId(c), label: b.label, slug });
    return send(c, api.addLinkResponse, { id: r.id, slug }, 201);
  }),
);
