import { Hono } from 'hono';
import type { AppEnv } from '../app';
import { requireAal2, requireAdmin, requireClient, requireOwner } from '../middleware';
import { body, handle, nowIso, pathId, send, type Ctx } from '../lib/http';
import * as api from '../contract';

// "This week" note (Phase 6c): the owner publishes; the assistant reads; a client reads only their own
// organization's project notes. Nothing is generated and no email goes out in this phase.

const client = new Hono<AppEnv>();
client.use('/weekly-updates', requireClient);
client.get(
  '/weekly-updates',
  handle(async (c) => send(c, api.weeklyUpdatesResponse, await c.get('deps').db.rpc<unknown>('client_list_weekly_updates', { personId: c.get('person')!.id }))),
);

const admin = new Hono<AppEnv>();
admin.use('/projects/:id/weekly-updates', requireAdmin, requireAal2);
const rpc = (c: Ctx, name: string, args: Record<string, unknown>) =>
  c.get('deps').db.rpc<unknown>(name, { adminId: c.get('admin')!.id, projectId: pathId(c), ...args, now: nowIso(c) });
admin.get('/projects/:id/weekly-updates', handle(async (c) => send(c, api.weeklyUpdatesResponse, await rpc(c, 'admin_list_weekly_updates', {}))));
admin.post(
  '/projects/:id/weekly-updates',
  requireOwner,
  handle(async (c) => send(c, api.weeklyUpdatesResponse, await rpc(c, 'admin_publish_weekly_update', await body(c, api.publishWeeklyUpdateRequest)), 201)),
);

export const weeklyUpdateRoutes = { client, admin };
