import { Hono } from 'hono';
import type { AppEnv } from '../app';
import { requireAal2, requireAdmin, requireOwner } from '../middleware';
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

// Notifications: my list, mark read or unread, delete. Only ever my own rows.
teamRoutes.get(
  '/notifications',
  handle(async (c) => send(c, api.teamNotificationsResponse, await c.get('deps').db.rpc('team_notifications_list', { adminId: adminId(c) }))),
);
teamRoutes.post(
  '/notifications/read',
  handle(async (c) => {
    const b = await body(c, api.markTeamNotificationsRequest);
    await c.get('deps').db.rpc('team_notifications_mark', { adminId: adminId(c), ...b, now: nowIso(c) });
    return send(c, api.okResponse, { ok: true });
  }),
);
teamRoutes.post(
  '/notifications/delete',
  handle(async (c) => {
    const b = await body(c, api.deleteTeamNotificationsRequest);
    await c.get('deps').db.rpc('team_notifications_delete', { adminId: adminId(c), ...b });
    return send(c, api.okResponse, { ok: true });
  }),
);

// ?organizationId=... for a record's comments, ?channelId=... for a channel; neither = General.
teamRoutes.get(
  '/messages',
  handle(async (c) => {
    const organizationId = c.req.query('organizationId') ?? '';
    const channelId = c.req.query('channelId') ?? '';
    const r = await c.get('deps').db.rpc('team_list', { adminId: adminId(c), organizationId, channelId, now: nowIso(c) });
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

// Reactions: the owner and the assistant both react (like messages, the one thing the assistant may write).
teamRoutes.post(
  '/messages/:id/reactions',
  handle(async (c) => {
    const b = await body(c, api.reactRequest);
    const r = await c.get('deps').db.rpc('team_react', { adminId: adminId(c), messageId: c.req.param('id'), ...b, now: nowIso(c) });
    return send(c, api.reactResponse, r);
  }),
);

// Channels: the owner makes, renames and archives them; the assistant only reads and posts.
teamRoutes.post(
  '/channels',
  requireOwner,
  handle(async (c) => {
    const b = await body(c, api.createChannelRequest);
    const r = await c.get('deps').db.rpc('team_channel_create', { adminId: adminId(c), ...b, now: nowIso(c) });
    return send(c, api.createChannelResponse, r, 201);
  }),
);

teamRoutes.patch(
  '/channels/:id',
  requireOwner,
  handle(async (c) => {
    const b = await body(c, api.renameChannelRequest);
    await c.get('deps').db.rpc('team_channel_rename', { adminId: adminId(c), channelId: c.req.param('id'), ...b, now: nowIso(c) });
    return send(c, api.okResponse, { ok: true });
  }),
);

teamRoutes.delete(
  '/channels/:id',
  requireOwner,
  handle(async (c) => {
    await c.get('deps').db.rpc('team_channel_archive', { adminId: adminId(c), channelId: c.req.param('id'), now: nowIso(c) });
    return send(c, api.okResponse, { ok: true });
  }),
);
