import { Hono } from 'hono';
import type { AppEnv } from '../app';
import { requireAal2, requireAdmin } from '../middleware';
import { body, handle, nowIso, send, type Ctx } from '../lib/http';
import * as api from '../contract';

// Team messages: the shared team chat and comments on a contact's record.
// Staff only, owner and assistant alike (CRM plan 3.4: messages and comments are
// the one thing the assistant may write). Clients never reach these routes.

export const teamRoutes = new Hono<AppEnv>();
teamRoutes.use('*', requireAdmin, requireAal2);

const adminId = (c: Ctx) => c.get('admin')!.id;

teamRoutes.get(
  '/summary',
  handle(async (c) => {
    const r = await c.get('deps').db.rpc('team_summary', { adminId: adminId(c) });
    return send(c, api.teamSummaryResponse, r);
  }),
);

// ?organizationId=... for a record's comments; none for the team chat.
teamRoutes.get(
  '/messages',
  handle(async (c) => {
    const organizationId = c.req.query('organizationId') ?? '';
    const r = await c.get('deps').db.rpc('team_list', { adminId: adminId(c), organizationId, now: nowIso(c) });
    return send(c, api.teamListResponse, r);
  }),
);

teamRoutes.post(
  '/messages',
  handle(async (c) => {
    const b = await body(c, api.postTeamMessageRequest);
    await c.get('deps').db.rpc('team_post', { adminId: adminId(c), ...b, now: nowIso(c) });
    return send(c, api.okResponse, { ok: true }, 201);
  }),
);
