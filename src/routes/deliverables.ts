import { Hono } from 'hono';
import type { AppEnv } from '../app';
import { requireAal2, requireAdmin, requireClient, requireOwner } from '../middleware';
import { body, handle, nowIso, pathId, send, type Ctx } from '../lib/http';
import * as api from '../contract';

// Deliverables (Phase 5a): the design document first, then each module, in order. A deliverable is
// locked until the one before it is approved. The owner manages the list; the assistant can read it;
// a client sees only their own organization's current project. Rounds and decisions come later.

const personId = (c: Ctx) => c.get('person')!.id;
const adminId = (c: Ctx) => c.get('admin')!.id;
type List = { deliverables: unknown[] };

const client = new Hono<AppEnv>();
client.use('/deliverables', requireClient);
client.use('/rounds/*', requireClient);
client.use('/project-comments', requireClient);
client.get(
  '/deliverables',
  handle(async (c) => {
    const r = await c.get('deps').db.rpc<unknown>('client_list_deliverables', { personId: personId(c) });
    return send(c, api.clientDeliverablesResponse, r);
  }),
);

// The client opened a round: noted once per person (the owner sees when it was first looked at).
client.post(
  '/rounds/:id/viewed',
  handle(async (c) => {
    await c.get('deps').db.rpc('client_mark_round_viewed', { personId: personId(c), roundId: pathId(c), now: nowIso(c) });
    return send(c, api.okResponse, { ok: true });
  }),
);

// The project conversation: questions that belong to no deliverable. Anyone on the client team writes.
client.get(
  '/project-comments',
  handle(async (c) => send(c, api.projectCommentsResponse, await c.get('deps').db.rpc<unknown>('client_list_project_comments', { personId: personId(c) }))),
);
client.post(
  '/project-comments',
  handle(async (c) => {
    const b = await body(c, api.addRoundCommentRequest);
    const r = await c.get('deps').db.rpc<unknown>('client_add_project_comment', { personId: personId(c), body: b.body, now: nowIso(c) });
    return send(c, api.projectCommentsResponse, r, 201);
  }),
);

// Comments on the open round: anyone on the client team.
client.post(
  '/rounds/:id/comments',
  handle(async (c) => {
    const b = await body(c, api.addRoundCommentRequest);
    const r = await c.get('deps').db.rpc<unknown>('client_add_round_comment', { personId: personId(c), roundId: pathId(c), body: b.body, now: nowIso(c) });
    return send(c, api.clientDeliverablesResponse, r, 201);
  }),
);

// The named approver decides the open round. The owner gets one short email (who, what, outcome; never the comment).
client.post(
  '/rounds/:id/decision',
  handle(async (c) => {
    const b = await body(c, api.decideRoundRequest);
    const deps = c.get('deps');
    const { event, ...list } = await deps.db.rpc<{ event: DecisionEvent } & Record<string, unknown>>('client_decide_round', {
      personId: personId(c), roundId: pathId(c), outcome: b.outcome, comment: b.comment, now: nowIso(c),
    });
    await alertOwner(deps, event, pathId(c));
    return send(c, api.clientDeliverablesResponse, list);
  }),
);

type DecisionEvent = { outcome: 'approved' | 'changes_requested'; title: string; round: number; organizationId: string; organizationName: string };
/** Email the active owner account(s). A failed email never fails the decision. */
async function alertOwner(deps: AppEnv['Variables']['deps'], e: DecisionEvent, roundId: string) {
  if (!deps.mailer) return;
  try {
    const staff = await deps.db.rpc<{ email: string; role: string; active: boolean }[]>('staff_list', {});
    for (const s of staff.filter((x) => x.active && x.role === 'owner')) {
      await deps.mailer.sendDecisionAlert({
        to: s.email, outcome: e.outcome, organization: e.organizationName, title: e.title, round: e.round, organizationId: e.organizationId,
        idempotencyKey: `decision-${roundId}`,
      });
    }
  } catch {
    // Status only, never the address.
    console.error('decision alert failed');
  }
}

const admin = new Hono<AppEnv>();
admin.use('/client-inbox', requireAdmin, requireAal2);
admin.use('/client-inbox/*', requireAdmin, requireAal2);
admin.use('/client-notifications', requireAdmin, requireAal2);
admin.use('/client-notifications/*', requireAdmin, requireAal2);
admin.use('/rounds/*', requireAdmin, requireAal2);
admin.use('/projects/:id/comments', requireAdmin, requireAal2);
admin.use('/projects/:id/deliverables', requireAdmin, requireAal2);
admin.use('/deliverables/*', requireAdmin, requireAal2);
admin.get(
  '/projects/:id/deliverables',
  handle(async (c) => {
    const r = await c.get('deps').db.rpc<unknown>('admin_list_deliverables', { adminId: adminId(c), projectId: pathId(c) });
    return send(c, api.adminDeliverablesResponse, r);
  }),
);
admin.post(
  '/projects/:id/deliverables',
  requireOwner,
  handle(async (c) => {
    const b = await body(c, api.addDeliverableRequest);
    const deliverables = await c.get('deps').db.rpc<List['deliverables']>('admin_add_deliverable', {
      adminId: adminId(c), projectId: pathId(c), title: b.title, isFinal: b.isFinal ?? false, reviewDays: b.reviewDays ?? 5, now: nowIso(c),
    });
    return send(c, api.deliverablesResponse, { deliverables }, 201);
  }),
);
admin.patch(
  '/deliverables/:id',
  requireOwner,
  handle(async (c) => {
    const b = await body(c, api.updateDeliverableRequest);
    const deliverables = await c.get('deps').db.rpc<List['deliverables']>('admin_update_deliverable', {
      adminId: adminId(c), deliverableId: pathId(c), ...b, now: nowIso(c),
    });
    return send(c, api.deliverablesResponse, { deliverables });
  }),
);
admin.post(
  '/deliverables/:id/move',
  requireOwner,
  handle(async (c) => {
    const b = await body(c, api.moveDeliverableRequest);
    const deliverables = await c.get('deps').db.rpc<List['deliverables']>('admin_move_deliverable', {
      adminId: adminId(c), deliverableId: pathId(c), direction: b.direction, now: nowIso(c),
    });
    return send(c, api.deliverablesResponse, { deliverables });
  }),
);
admin.post(
  '/deliverables/:id/rounds',
  requireOwner,
  handle(async (c) => {
    const b = await body(c, api.postRoundRequest);
    const deliverables = await c.get('deps').db.rpc<List['deliverables']>('admin_post_round', {
      adminId: adminId(c), deliverableId: pathId(c), documentId: b.documentId ?? null, linkUrl: b.linkUrl ?? null, note: b.note, now: nowIso(c),
    });
    return send(c, api.deliverablesResponse, { deliverables }, 201);
  }),
);
// The client inbox: everything clients wrote, in one list. Every active staff member reads it and marks their own
// copy read; replying uses the project messages route above (owner or assistant).
admin.get(
  '/client-inbox',
  handle(async (c) => send(c, api.clientInboxResponse, await c.get('deps').db.rpc<unknown>('admin_client_inbox', { adminId: adminId(c), now: nowIso(c) }))),
);
admin.get(
  '/client-inbox/:id',
  handle(async (c) => send(c, api.clientInboxThreadResponse, await c.get('deps').db.rpc<unknown>('admin_client_inbox_thread', { adminId: adminId(c), organizationId: pathId(c) }))),
);
admin.post(
  '/client-inbox/:id/seen',
  handle(async (c) => {
    await c.get('deps').db.rpc('admin_client_inbox_seen', { adminId: adminId(c), organizationId: pathId(c), now: nowIso(c) });
    return send(c, api.okResponse, { ok: true });
  }),
);
// Notifications: a running list of what clients wrote, per staff member. Mark read or unread, delete from my own list.
admin.get(
  '/client-notifications',
  handle(async (c) => send(c, api.clientItemsResponse, await c.get('deps').db.rpc<unknown>('admin_client_items', { adminId: adminId(c), now: nowIso(c) }))),
);
admin.post(
  '/client-notifications/read',
  handle(async (c) => {
    const b = await body(c, api.markClientItemsRequest);
    await c.get('deps').db.rpc('admin_client_items_mark', { adminId: adminId(c), ...b, now: nowIso(c) });
    return send(c, api.okResponse, { ok: true });
  }),
);
admin.post(
  '/client-notifications/delete',
  handle(async (c) => {
    const b = await body(c, api.deleteClientItemsRequest);
    await c.get('deps').db.rpc('admin_client_items_delete', { adminId: adminId(c), ...b, now: nowIso(c) });
    return send(c, api.okResponse, { ok: true });
  }),
);
admin.get(
  '/projects/:id/comments',
  handle(async (c) => send(c, api.projectCommentsResponse, await c.get('deps').db.rpc<unknown>('admin_list_project_comments', { adminId: adminId(c), projectId: pathId(c) }))),
);
admin.post(
  '/projects/:id/comments',
  handle(async (c) => {
    const b = await body(c, api.addRoundCommentRequest);
    const r = await c.get('deps').db.rpc<unknown>('admin_add_project_comment', { adminId: adminId(c), projectId: pathId(c), body: b.body, now: nowIso(c) });
    return send(c, api.projectCommentsResponse, r, 201);
  }),
);
admin.post(
  '/rounds/:id/comments',
  requireOwner,
  handle(async (c) => {
    const b = await body(c, api.addRoundCommentRequest);
    const deliverables = await c.get('deps').db.rpc<List['deliverables']>('admin_add_round_comment', { adminId: adminId(c), roundId: pathId(c), body: b.body, now: nowIso(c) });
    return send(c, api.deliverablesResponse, { deliverables }, 201);
  }),
);
admin.delete(
  '/deliverables/:id',
  requireOwner,
  handle(async (c) => {
    const deliverables = await c.get('deps').db.rpc<List['deliverables']>('admin_remove_deliverable', { adminId: adminId(c), deliverableId: pathId(c) });
    return send(c, api.deliverablesResponse, { deliverables });
  }),
);

export const deliverableRoutes = { client, admin };
