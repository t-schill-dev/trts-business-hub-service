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
client.get(
  '/deliverables',
  handle(async (c) => {
    const r = await c.get('deps').db.rpc<unknown>('client_list_deliverables', { personId: personId(c) });
    return send(c, api.clientDeliverablesResponse, r);
  }),
);

const admin = new Hono<AppEnv>();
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
admin.delete(
  '/deliverables/:id',
  requireOwner,
  handle(async (c) => {
    const deliverables = await c.get('deps').db.rpc<List['deliverables']>('admin_remove_deliverable', { adminId: adminId(c), deliverableId: pathId(c) });
    return send(c, api.deliverablesResponse, { deliverables });
  }),
);

export const deliverableRoutes = { client, admin };
