import { Hono } from 'hono';
import type { AppEnv } from '../app';
import { requireAal2, requireAdmin, requireClient, requireOwner } from '../middleware';
import { body, handle, nowIso, pathId, send, type Ctx } from '../lib/http';
import * as api from '../contract';

// Actions: what the owner asks of a client (send documents, pay an invoice, anything else).
// The owner sends and closes them; a client can mark a documents or other action Done.

const personId = (c: Ctx) => c.get('person')!.id;
const adminId = (c: Ctx) => c.get('admin')!.id;

const client = new Hono<AppEnv>();
client.use('/actions', requireClient);
client.use('/actions/*', requireClient);
client.get(
  '/actions',
  handle(async (c) => {
    const actions = await c.get('deps').db.rpc<unknown[]>('client_list_actions', { personId: personId(c) });
    return send(c, api.actionsResponse, { actions });
  }),
);
client.post(
  '/actions/:id/done',
  handle(async (c) => {
    await c.get('deps').db.rpc('client_complete_action', { personId: personId(c), actionId: pathId(c), now: nowIso(c) });
    return send(c, api.okResponse, { ok: true });
  }),
);

const admin = new Hono<AppEnv>();
admin.use('/clients/:id/actions', requireAdmin, requireAal2);
admin.use('/actions/*', requireAdmin, requireAal2);
admin.use('/steps/:id/action', requireAdmin, requireAal2);
admin.get(
  '/clients/:id/actions',
  handle(async (c) => {
    const actions = await c.get('deps').db.rpc<unknown[]>('admin_list_actions', { adminId: adminId(c), organizationId: pathId(c) });
    return send(c, api.actionsResponse, { actions });
  }),
);
admin.post(
  '/clients/:id/actions',
  requireOwner,
  handle(async (c) => {
    const b = await body(c, api.createActionRequest);
    const created = await c.get('deps').db.rpc('admin_create_action', {
      adminId: adminId(c),
      organizationId: pathId(c),
      kind: b.kind,
      title: b.title,
      note: b.note,
      linkUrl: b.linkUrl ?? null,
      dueOn: b.dueOn ?? null,
      now: nowIso(c),
    });
    return send(c, api.actionRecord, created, 201);
  }),
);
admin.post(
  '/steps/:id/action',
  requireOwner,
  handle(async (c) => {
    const b = await body(c, api.sendStepActionRequest);
    const created = await c.get('deps').db.rpc('admin_send_step_action', { adminId: adminId(c), stepId: pathId(c), documentId: b.documentId ?? null, now: nowIso(c) });
    return send(c, api.actionRecord, created, 201);
  }),
);
admin.post(
  '/actions/:id/status',
  requireOwner,
  handle(async (c) => {
    const b = await body(c, api.setActionStatusRequest);
    const updated = await c.get('deps').db.rpc('admin_set_action_status', { adminId: adminId(c), actionId: pathId(c), status: b.status, now: nowIso(c) });
    return send(c, api.actionRecord, updated);
  }),
);

export const actionRoutes = { client, admin };
