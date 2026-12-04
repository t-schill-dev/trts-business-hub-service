import { Hono } from 'hono';
import type { AppEnv } from '../app';
import { requireAal2, requireAdmin, requireOwner } from '../middleware';
import { setSessionCookies } from '../lib/cookies';
import { DbError } from '../lib/db';
import { body, handle, nowIso, pathId, send, type Ctx } from '../lib/http';
import * as api from '../contract';
import { RESEND_WAIT_MS, SIGNING_LIMITS } from '../policy';

// Admin console (Phase 2): clients, Add client wizard, invitations, people,
// approver, people limit, private notes, default onboarding steps.
// Phase 3: step controls (Mark done, Skip, Reopen, Edit link), signing
// counter, document request items, move to the Project phase.
// Every route: signed-in admin AND authenticator step done (aal2), checked
// before anything else. Clients get 403 whatever they try.

export const adminConsoleRoutes = new Hono<AppEnv>();
adminConsoleRoutes.use('/clients/*', requireAdmin, requireAal2);
adminConsoleRoutes.use('/clients', requireAdmin, requireAal2);
adminConsoleRoutes.use('/people/*', requireAdmin, requireAal2);
adminConsoleRoutes.use('/projects/*', requireAdmin, requireAal2);
adminConsoleRoutes.use('/notes/*', requireAdmin, requireAal2);
adminConsoleRoutes.use('/templates/*', requireAdmin, requireAal2);
adminConsoleRoutes.use('/steps/*', requireAdmin, requireAal2);
adminConsoleRoutes.use('/signing-counter', requireAdmin, requireAal2);
adminConsoleRoutes.use('/documenso/*', requireAdmin, requireAal2);
adminConsoleRoutes.use('/upload-items/*', requireAdmin, requireAal2);
adminConsoleRoutes.use('/staff', requireAdmin, requireAal2);
adminConsoleRoutes.use('/staff/*', requireAdmin, requireAal2);

const adminId = (c: Ctx) => c.get('admin')!.id;

/**
 * Sensitive actions (remove person, change approver, change people limit) ask
 * for the authenticator code again (plan section 7, R8). A correct code also
 * renews the session.
 */
async function confirmAuthenticator(c: Ctx, code: string): Promise<boolean> {
  const { auth } = c.get('deps');
  const token = c.get('accessToken');
  const factor = await auth.getVerifiedTotpFactor(token);
  if (!factor) return false;
  const tokens = await auth.verifyTotp(token, factor, code);
  if (!tokens) return false;
  setSessionCookies(c, tokens.accessToken, tokens.refreshToken);
  c.set('accessToken', tokens.accessToken);
  return true;
}

export interface InviteTarget {
  personId: string;
  organizationId: string;
  email: string;
  displayName: string;
  organizationName: string;
  invitedAt: string | null;
  lastInvitedAt: string | null;
}

type InviteResult = api.InviteResult;

/**
 * For each person: create their sign-in account (no self sign-up), send the
 * welcome email, then open sign-in for them. A person counts as invited only
 * once the email went out.
 */
export async function invite(c: Ctx, targets: InviteTarget[]): Promise<InviteResult[]> {
  const { auth, directory, mailer, db, now } = c.get('deps');
  if (!mailer) throw new DbError('email_not_configured');
  const results: InviteResult[] = [];
  for (const t of targets) {
    const last = t.lastInvitedAt ? new Date(t.lastInvitedAt).getTime() : 0;
    if (last && now().getTime() - last < RESEND_WAIT_MS) {
      results.push({ personId: t.personId, result: 'too_soon' });
      continue;
    }
    try {
      // Point the client record at this account. A record can keep an old id
      // (for example after the account was deleted), which blocks sign-in codes.
      const authUserId = await auth.ensureUser(t.email);
      await directory.linkAuthUser('person', t.personId, authUserId);
      await mailer.sendWelcome({
        to: t.email,
        displayName: t.displayName,
        organizationName: t.organizationName,
        idempotencyKey: `invite-${t.personId}-${Math.floor(now().getTime() / RESEND_WAIT_MS)}`,
      });
      await db.rpc('admin_mark_invited', { adminId: adminId(c), personId: t.personId, now: nowIso(c) });
      results.push({ personId: t.personId, result: 'sent' });
    } catch (err) {
      console.error('invitation failed:', err instanceof Error ? err.message.replace(/\S+@\S+/g, '<email>') : 'unknown');
      results.push({ personId: t.personId, result: 'failed' });
    }
  }
  return results;
}

// ------------------------------------------------------------------ clients

adminConsoleRoutes.get(
  '/clients',
  handle(async (c) => {
    const clients = await c.get('deps').db.rpc('admin_list_clients', { now: nowIso(c) });
    return send(c, api.listClientsResponse, { clients });
  }),
);

adminConsoleRoutes.get(
  '/clients/:id',
  handle(async (c) => {
    const organizationId = pathId(c);
    const client = await c.get('deps').db.rpc('admin_get_client', { organizationId, now: nowIso(c) });
    if (!client) return c.json({ error: 'not_found' }, 404);
    return send(c, api.clientPageResponse, client);
  }),
);

/**
 * Preview client view: Home and Getting started as one of the client's people
 * sees them, read only (GET only, so the assistant may open it too). The person
 * must be an active member of this client; the client functions then scope
 * everything to that person's own organization, as they do for the client.
 */
adminConsoleRoutes.get(
  '/clients/:id/preview',
  handle(async (c) => {
    const organizationId = pathId(c);
    const { db, site } = c.get('deps');
    const client = await db.rpc<{
      organization: { name: string };
      people: { id: string; email: string; displayName: string | null; active: boolean; invitedAt: string | null }[];
    } | null>('admin_get_client', { organizationId, now: nowIso(c) });
    if (!client) return c.json({ error: 'not_found' }, 404);
    const people = client.people.filter((x) => x.active);
    const wanted = c.req.query('personId');
    const chosen = wanted
      ? people.find((x) => x.id === wanted)
      : (people.find((x) => x.invitedAt) ?? people[0]);
    if (wanted && !chosen) return c.json({ error: 'not_found' }, 404);
    let overview: Record<string, unknown> | null = null;
    let steps: unknown = null;
    if (chosen) {
      const r = await db.rpc<Record<string, unknown>>('client_overview', { personId: chosen.id });
      overview = {
        nextStep: null,
        approverStep: null,
        stepsDone: 0,
        stepsTotal: 0,
        waitingOnYou: [],
        waitingOnApprover: [],
        waitingOnOwner: [],
        ...r,
        contact: { name: site.ownerName, title: site.ownerTitle, email: site.contactEmail },
      };
      steps = await db.rpc('client_steps', { personId: chosen.id });
    }
    return send(c, api.clientPreviewResponse, {
      organizationName: client.organization.name,
      people: people.map((x) => ({ id: x.id, name: x.displayName || null, email: x.email })),
      personId: chosen?.id ?? null,
      overview,
      steps,
    });
  }),
);

/** Archive a client (hidden from the list, nothing else changes) or restore it. */
adminConsoleRoutes.post(
  '/clients/:id/archive',
  handle(async (c) => {
    const organizationId = pathId(c);
    const b = await body(c, api.archiveClientRequest);
    await c.get('deps').db.rpc('admin_set_client_archived', { adminId: adminId(c), organizationId, archived: b.archived });
    return send(c, api.okResponse, { ok: true });
  }),
);

/** Archive a client (hidden from the list, nothing else changes) or restore it. */
adminConsoleRoutes.post(
  '/clients/:id/archive',
  handle(async (c) => {
    const organizationId = pathId(c);
    const b = await body(c, api.archiveClientRequest);
    await c.get('deps').db.rpc('admin_set_client_archived', { adminId: adminId(c), organizationId, archived: b.archived });
    return send(c, api.okResponse, { ok: true });
  }),
);

/** What a delete would remove, for the warning screen. */
adminConsoleRoutes.get(
  '/clients/:id/delete-summary',
  handle(async (c) => {
    const summary = await c.get('deps').db.rpc('admin_client_delete_summary', { adminId: adminId(c), organizationId: pathId(c) });
    return send(c, api.deleteSummaryResponse, summary);
  }),
);

/**
 * Delete a client or lead for good. The owner types the name again and gives the authenticator
 * code. Everything attached goes with it: people, projects, steps, files (also from storage), deals.
 */
adminConsoleRoutes.post(
  '/clients/:id/delete',
  handle(async (c) => {
    const organizationId = pathId(c);
    const b = await body(c, api.deleteClientRequest);
    const { db, auth } = c.get('deps');
    const summary = await db.rpc<{ name: string }>('admin_client_delete_summary', { adminId: adminId(c), organizationId });
    if (b.name.trim().toLowerCase() !== summary.name.trim().toLowerCase()) return c.json({ error: 'name_mismatch' }, 409);
    if (!(await confirmAuthenticator(c, b.totpCode))) return c.json({ error: 'authenticator_code_wrong' }, 401);
    const gone = await db.rpc<{ r2Keys: string[]; authUserIds: string[] }>('admin_delete_client', { adminId: adminId(c), organizationId });
    // The records are gone. Now the stored files and any open sessions; a failure here is only logged.
    const storage = c.get('deps').storage;
    let leftInStorage = 0;
    for (const key of gone.r2Keys) {
      try {
        await storage?.remove(key);
      } catch {
        leftInStorage += 1;
      }
    }
    for (const authUserId of gone.authUserIds) {
      try {
        await auth.signOutEverywhere(authUserId);
      } catch {
        // Access is already gone: the people rows no longer exist.
      }
    }
    if (leftInStorage) console.error('client deleted; stored files not removed:', leftInStorage);
    return send(c, api.okResponse, { ok: true });
  }),
);

/** Start a project for a client that has none open (restored, or never came through the pipeline). */
adminConsoleRoutes.post(
  '/clients/:id/start-project',
  handle(async (c) => {
    const organizationId = pathId(c);
    const b = await body(c, api.startProjectRequest);
    const steps = b.steps.map((s) => ({
      ...s,
      link: s.link ?? (s.linkSlot ? (b.links[s.linkSlot] ?? null) : null),
      signingProvider: s.linkSlot === 'agreement' ? b.signingProvider : null,
    }));
    const created = await c.get('deps').db.rpc('admin_start_project', {
      adminId: adminId(c),
      organizationId,
      project: b.project,
      approverPersonId: b.approverPersonId,
      steps,
      now: nowIso(c),
    });
    return send(c, api.startProjectResponse, created, 201);
  }),
);

/** Add client wizard. Saves a draft; with send: true also sends the invitations. */
adminConsoleRoutes.post(
  '/clients',
  handle(async (c) => {
    const b = await body(c, api.createClientRequest);
    if (b.contacts.length > b.organization.peopleLimit) return c.json({ error: 'people_limit' }, 409);
    // A step without its own link takes the link entered for its slot. The
    // agreement link records which signing tool it is in.
    const steps = b.steps.map((s) => ({
      ...s,
      link: s.link ?? (s.linkSlot ? (b.links[s.linkSlot] ?? null) : null),
      signingProvider: s.linkSlot === 'agreement' ? b.signingProvider : null,
    }));

    const { db, mailer } = c.get('deps');
    const created = await db.rpc<{ organizationId: string; projectId: string }>('admin_create_client', {
      adminId: adminId(c),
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

adminConsoleRoutes.patch(
  '/clients/:id',
  handle(async (c) => {
    const organizationId = pathId(c);
    const { name } = await body(c, api.renameClientRequest);
    await c.get('deps').db.rpc('admin_update_client', { adminId: adminId(c), organizationId, name });
    return send(c, api.okResponse, { ok: true });
  }),
);

/** Send the invitations a draft client has not had yet. */
adminConsoleRoutes.post(
  '/clients/:id/invitations',
  handle(async (c) => {
    const organizationId = pathId(c);
    await body(c, api.emptyRequest);
    if (!c.get('deps').mailer) return c.json({ error: 'email_not_configured' }, 503);
    const targets = await c.get('deps').db.rpc<InviteTarget[]>('admin_invite_targets', { organizationId });
    return send(c, api.invitationsResponse, { invitations: await invite(c, targets) });
  }),
);

adminConsoleRoutes.post(
  '/clients/:id/people',
  handle(async (c) => {
    const organizationId = pathId(c);
    const b = await body(c, api.addPersonRequest);
    const { db, mailer } = c.get('deps');
    const { personId } = await db.rpc<{ personId: string }>('admin_add_person', {
      adminId: adminId(c),
      organizationId,
      displayName: b.displayName,
      email: b.email,
    });
    const r = api.addPersonResponse;
    if (!b.sendInvitation) return send(c, r, { personId }, 201);
    if (!mailer) return send(c, r, { personId, invitationError: 'email_not_configured' }, 201);
    const targets = await db.rpc<InviteTarget[]>('admin_invite_targets', { personId });
    const [invitation] = await invite(c, targets);
    return send(c, r, { personId, invitation }, 201);
  }),
);

adminConsoleRoutes.post(
  '/clients/:id/people-limit',
  handle(async (c) => {
    const organizationId = pathId(c);
    const b = await body(c, api.setPeopleLimitRequest);
    if (!(await confirmAuthenticator(c, b.totpCode))) return c.json({ error: 'authenticator_code_wrong' }, 401);
    await c.get('deps').db.rpc('admin_set_people_limit', {
      adminId: adminId(c),
      organizationId,
      peopleLimit: b.peopleLimit,
    });
    return send(c, api.okResponse, { ok: true });
  }),
);

// ------------------------------------------------------------------- people

/** Send the welcome email again (at most once a minute per person). */
adminConsoleRoutes.post(
  '/people/:id/invitation',
  handle(async (c) => {
    const personId = pathId(c);
    await body(c, api.emptyRequest);
    if (!c.get('deps').mailer) return c.json({ error: 'email_not_configured' }, 503);
    const targets = await c.get('deps').db.rpc<InviteTarget[]>('admin_invite_targets', { personId });
    if (targets.length === 0) return c.json({ error: 'not_found' }, 404);
    const [invitation] = await invite(c, targets);
    if (invitation!.result === 'too_soon') return c.json({ error: 'too_soon' }, 429);
    if (invitation!.result === 'failed') return c.json({ error: 'email_failed' }, 502);
    return send(c, api.resendInvitationResponse, { invitation });
  }),
);

/** Remove access: takes effect on the person's next request, and their sessions are ended. */
adminConsoleRoutes.post(
  '/people/:id/remove',
  handle(async (c) => {
    const personId = pathId(c);
    const b = await body(c, api.removePersonRequest);
    if (!(await confirmAuthenticator(c, b.totpCode))) return c.json({ error: 'authenticator_code_wrong' }, 401);
    const { db, auth } = c.get('deps');
    const { authUserId } = await db.rpc<{ authUserId: string | null }>('admin_remove_person', {
      adminId: adminId(c),
      personId,
    });
    let signedOut = true;
    if (authUserId) {
      try {
        await auth.signOutEverywhere(authUserId);
      } catch {
        // Access is already gone (active = false is checked on every request).
        signedOut = false;
      }
    }
    return send(c, api.removePersonResponse, { ok: true, signedOut });
  }),
);

/** Undo a removal: the person can sign in again. Same row, so the email stays theirs. */
adminConsoleRoutes.post(
  '/people/:id/reactivate',
  handle(async (c) => {
    const personId = pathId(c);
    const b = await body(c, api.reactivatePersonRequest);
    if (!(await confirmAuthenticator(c, b.totpCode))) return c.json({ error: 'authenticator_code_wrong' }, 401);
    await c.get('deps').db.rpc('admin_reactivate_person', { adminId: adminId(c), personId });
    return send(c, api.okResponse, { ok: true });
  }),
);

// ----------------------------------------------------------------- projects

adminConsoleRoutes.post(
  '/projects/:id/approver',
  handle(async (c) => {
    const projectId = pathId(c);
    const b = await body(c, api.setApproverRequest);
    if (!(await confirmAuthenticator(c, b.totpCode))) return c.json({ error: 'authenticator_code_wrong' }, 401);
    await c.get('deps').db.rpc('admin_set_approver', { adminId: adminId(c), projectId, personId: b.personId });
    return send(c, api.okResponse, { ok: true });
  }),
);

// -------------------------------------------------------------------- notes

adminConsoleRoutes.post(
  '/clients/:id/notes',
  handle(async (c) => {
    const organizationId = pathId(c);
    const b = await body(c, api.noteRequest);
    const r = await c.get('deps').db.rpc('admin_add_note', { adminId: adminId(c), organizationId, body: b.body });
    return send(c, api.addNoteResponse, r, 201);
  }),
);

adminConsoleRoutes.patch(
  '/notes/:id',
  handle(async (c) => {
    const noteId = pathId(c);
    const b = await body(c, api.noteRequest);
    await c.get('deps').db.rpc('admin_update_note', { adminId: adminId(c), noteId, body: b.body });
    return send(c, api.okResponse, { ok: true });
  }),
);

adminConsoleRoutes.delete(
  '/notes/:id',
  handle(async (c) => {
    const noteId = pathId(c);
    await c.get('deps').db.rpc('admin_delete_note', { adminId: adminId(c), noteId });
    return send(c, api.okResponse, { ok: true });
  }),
);

// ---------------------------------------------------------------- templates

adminConsoleRoutes.get(
  '/templates/default',
  handle(async (c) => {
    const t = await c.get('deps').db.rpc('admin_get_default_template', { stage: 'onboarding' });
    if (!t) return c.json({ error: 'not_found' }, 404);
    return send(c, api.defaultStepsResponse, t);
  }),
);

adminConsoleRoutes.put(
  '/templates/default',
  handle(async (c) => {
    const { items } = await body(c, api.saveDefaultStepsRequest);
    await c.get('deps').db.rpc('admin_save_default_template', { adminId: adminId(c), stage: 'onboarding', items });
    return send(c, api.okResponse, { ok: true });
  }),
);

// -------------------------------------------------------------------- steps

/** Mark done, Skip, Reopen, and Edit link (with the signing tool for the agreement). */
adminConsoleRoutes.patch(
  '/steps/:id',
  handle(async (c) => {
    const stepId = pathId(c);
    const b = await body(c, api.updateStepRequest);
    const { db } = c.get('deps');
    if (b.link !== undefined) {
      await db.rpc('admin_set_step_link', {
        adminId: adminId(c),
        stepId,
        link: b.link,
        signingProvider: b.signingProvider ?? null,
        now: nowIso(c),
      });
    }
    if (b.status !== undefined) {
      await db.rpc('admin_set_step_status', { adminId: adminId(c), stepId, status: b.status, now: nowIso(c) });
    }
    return send(c, api.okResponse, { ok: true });
  }),
);

/** Agreements sent this month per signing tool (whole account), and which tool to use next. */
async function signingCounter(c: Ctx) {
  const counts = await c.get('deps').db.rpc<{ monthStart: string; pandadoc: number; documenso: number }>(
    'admin_signing_counter',
    { now: nowIso(c) },
  );
  const providers = SIGNING_LIMITS.map((p) => ({ provider: p.provider, used: counts[p.provider], limit: p.limit }));
  const suggested = providers.find((p) => p.used < p.limit)?.provider ?? null;
  return send(c, api.signingCounterResponse, { monthStart: counts.monthStart, providers, suggested });
}

/** For the Add client wizard (no client yet). */
adminConsoleRoutes.get('/signing-counter', handle(signingCounter));

/** On the client page. */
adminConsoleRoutes.get(
  '/clients/:id/signing-counter',
  handle(async (c) => {
    const organizationId = pathId(c);
    const page = await c.get('deps').db.rpc('admin_get_client', { organizationId, now: nowIso(c) });
    if (!page) return c.json({ error: 'not_found' }, 404);
    return signingCounter(c);
  }),
);

/** Documents signed through Documenso, counted from the webhook events (admin console). */
adminConsoleRoutes.get(
  '/documenso/counts',
  handle(async (c) => {
    const counts = await c.get('deps').db.rpc<Record<string, unknown>>('documenso_counts', { now: nowIso(c) });
    return send(c, api.documensoCountsResponse, counts as api.DocumensoCounts);
  }),
);

/** The comment thread on a step, for the owner. */
adminConsoleRoutes.get(
  '/steps/:id/comments',
  handle(async (c) => {
    const stepId = pathId(c);
    const r = await c.get('deps').db.rpc('admin_list_comments', { adminId: adminId(c), stepId });
    return send(c, api.commentsResponse, r);
  }),
);

adminConsoleRoutes.post(
  '/steps/:id/comments',
  handle(async (c) => {
    const stepId = pathId(c);
    const { body: text } = await body(c, api.addCommentRequest);
    const db = c.get('deps').db;
    await db.rpc('admin_add_comment', { adminId: adminId(c), stepId, body: text, now: nowIso(c) });
    const r = await db.rpc('admin_list_comments', { adminId: adminId(c), stepId });
    return send(c, api.commentsResponse, r, 201);
  }),
);

/** Turn the comment thread on or off for one step. */
adminConsoleRoutes.put(
  '/steps/:id/comments-on',
  handle(async (c) => {
    const stepId = pathId(c);
    const { enabled } = await body(c, api.setCommentsRequest);
    await c.get('deps').db.rpc('admin_set_step_comments', { adminId: adminId(c), stepId, enabled, now: nowIso(c) });
    return send(c, api.okResponse, { ok: true });
  }),
);

/** Replace the list of documents an upload step asks for. */
adminConsoleRoutes.put(
  '/steps/:id/upload-items',
  handle(async (c) => {
    const stepId = pathId(c);
    const { items } = await body(c, api.saveUploadItemsRequest);
    const r = await c.get('deps').db.rpc('admin_upload_items_save', { adminId: adminId(c), stepId, items });
    return send(c, api.uploadItemsResponse, r);
  }),
);

/** Mark one requested document Received (or Still needed again). */
adminConsoleRoutes.post(
  '/upload-items/:id/received',
  handle(async (c) => {
    const itemId = pathId(c);
    const { received } = await body(c, api.itemReceivedRequest);
    await c.get('deps').db.rpc('admin_mark_item_received', { adminId: adminId(c), itemId, received, now: nowIso(c) });
    return send(c, api.okResponse, { ok: true });
  }),
);

/** Onboarding to Project phase, once every step is done or skipped. */
adminConsoleRoutes.post(
  '/projects/:id/phase',
  handle(async (c) => {
    const projectId = pathId(c);
    await body(c, api.movePhaseRequest);
    await c.get('deps').db.rpc('admin_move_to_project_phase', { adminId: adminId(c), projectId });
    return send(c, api.okResponse, { ok: true });
  }),
);

/** The owner closes a project by hand. Its files are removed 6 months later. */
adminConsoleRoutes.post(
  '/projects/:id/close',
  handle(async (c) => {
    const projectId = pathId(c);
    await c.get('deps').db.rpc('admin_close_project', { adminId: adminId(c), projectId });
    return send(c, api.okResponse, { ok: true });
  }),
);

// -------------------------------------------------------------- team and roles

/** Settings, Team and roles: who has staff access. Both roles can read it. */
adminConsoleRoutes.get(
  '/staff',
  handle(async (c) => {
    const rows = await c.get('deps').db.rpc<Omit<api.StaffMember, 'you'>[]>('staff_list', {});
    const me = adminId(c);
    return send(c, api.staffListResponse, { staff: rows.map((r) => ({ ...r, you: r.id === me })) });
  }),
);

/** Add the assistant. They sign in with an email code and must set up an authenticator app first. */
adminConsoleRoutes.post(
  '/staff',
  requireOwner,
  handle(async (c) => {
    const b = await body(c, api.addAssistantRequest);
    if (!(await confirmAuthenticator(c, b.totpCode))) return c.json({ error: 'authenticator_code_wrong' }, 401);
    const r = await c.get('deps').db.rpc('staff_add_assistant', { adminId: adminId(c), email: b.email });
    return send(c, api.addAssistantResponse, r, 201);
  }),
);

/** Remove the assistant's access: takes effect on their next request, and their sessions are ended. */
adminConsoleRoutes.post(
  '/staff/:id/remove',
  requireOwner,
  handle(async (c) => {
    const staffId = pathId(c);
    const b = await body(c, api.removeStaffRequest);
    if (!(await confirmAuthenticator(c, b.totpCode))) return c.json({ error: 'authenticator_code_wrong' }, 401);
    const { db, auth } = c.get('deps');
    const { authUserId } = await db.rpc<{ authUserId: string | null }>('staff_remove', { adminId: adminId(c), staffId });
    let signedOut = true;
    if (authUserId) {
      try {
        await auth.signOutEverywhere(authUserId);
      } catch {
        signedOut = false;
      }
    }
    return send(c, api.removePersonResponse, { ok: true, signedOut });
  }),
);
