import { Hono } from 'hono';
import type { AppEnv } from '../app';
import { requireAal2, requireAdmin, requireOwner } from '../middleware';
import { body, handle, nowIso, pathId, send, type Ctx } from '../lib/http';
import * as api from '../contract';

// CRM Phase 1: leads, contacts, deals and the pipeline.
// Every route: signed-in staff AND authenticator step done (aal2). Reads are for
// the owner and the assistant; every change is owner-only, checked here and
// again inside the database function (CRM plan 3.4).

export const crmRoutes = new Hono<AppEnv>();
crmRoutes.use('*', requireAdmin, requireAal2);

const adminId = (c: Ctx) => c.get('admin')!.id;

crmRoutes.get(
  '/board',
  handle(async (c) => {
    const cards = await c.get('deps').db.rpc('crm_board', {});
    return send(c, api.crmBoardResponse, { cards });
  }),
);

crmRoutes.get(
  '/contacts',
  handle(async (c) => {
    const contacts = await c.get('deps').db.rpc('crm_list_contacts', {});
    return send(c, api.crmContactsResponse, { contacts });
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
    return send(c, api.createLeadResponse, result, 201);
  }),
);

crmRoutes.post(
  '/deals/:id/stage',
  requireOwner,
  handle(async (c) => {
    const b = await body(c, api.moveStageRequest);
    await c.get('deps').db.rpc('crm_move_stage', { adminId: adminId(c), dealId: pathId(c), stage: b.stage, now: nowIso(c) });
    return send(c, api.okResponse, { ok: true });
  }),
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
