import { Hono } from 'hono';
import type { AppEnv } from '../app';
import { requireAal2, requireAdmin, requireClient, requireOwner } from '../middleware';
import { body, handle, nowIso, pathId, send, type Ctx } from '../lib/http';
import * as api from '../contract';

// Requirements and change requests (Phase 6b). A client adds and discusses requirements of their own
// organization; only the named approver approves a change request. The owner triages; the assistant reads.

const personId = (c: Ctx) => c.get('person')!.id;
const adminId = (c: Ctx) => c.get('admin')!.id;

const client = new Hono<AppEnv>();
client.use('/requirements', requireClient);
client.use('/requirements/*', requireClient);
const crpc = (c: Ctx, name: string, args: Record<string, unknown> = {}) =>
  c.get('deps').db.rpc<unknown>(name, { personId: personId(c), ...args, now: nowIso(c) });
client.get('/requirements', handle(async (c) => send(c, api.clientRequirementsResponse, await crpc(c, 'client_list_requirements'))));
client.post(
  '/requirements',
  handle(async (c) => send(c, api.clientRequirementsResponse, await crpc(c, 'client_add_requirement', await body(c, api.addRequirementRequest)), 201)),
);
client.post(
  '/requirements/:id/comments',
  handle(async (c) => {
    const b = await body(c, api.addRoundCommentRequest);
    return send(c, api.clientRequirementsResponse, await crpc(c, 'client_add_requirement_comment', { requirementId: pathId(c), body: b.body }), 201);
  }),
);
client.post(
  '/requirements/:id/approve',
  handle(async (c) => send(c, api.clientRequirementsResponse, await crpc(c, 'client_approve_requirement', { requirementId: pathId(c) }))),
);

const admin = new Hono<AppEnv>();
admin.use('/requirements', requireAdmin, requireAal2);
admin.use('/requirements/*', requireAdmin, requireAal2);
const arpc = (c: Ctx, name: string, args: Record<string, unknown> = {}) =>
  c.get('deps').db.rpc<unknown>(name, { adminId: adminId(c), ...args, now: nowIso(c) });
admin.get(
  '/requirements',
  handle(async (c) =>
    send(c, api.adminRequirementsResponse, await arpc(c, 'admin_list_requirements', {
      organizationId: c.req.query('organizationId') ?? null,
      projectId: c.req.query('projectId') ?? null,
    })),
  ),
);
admin.post(
  '/requirements/:id/status',
  requireOwner,
  handle(async (c) => send(c, api.requirementRecord, await arpc(c, 'admin_triage_requirement', { requirementId: pathId(c), ...(await body(c, api.triageRequirementRequest)) }))),
);
admin.post(
  '/requirements/:id/comments',
  requireOwner,
  handle(async (c) => {
    const b = await body(c, api.addRoundCommentRequest);
    return send(c, api.requirementRecord, await arpc(c, 'admin_add_requirement_comment', { requirementId: pathId(c), body: b.body }), 201);
  }),
);

export const requirementRoutes = { client, admin };
