import { Hono } from 'hono';
import type { AppEnv } from '../app';
import { requireAal2, requireAdmin, requireClient, requireOwner } from '../middleware';
import { body, handle, nowIso, send, type Ctx } from '../lib/http';
import * as api from '../contract';

// The bell, the reminders switch, and the owner's overdue list (Phase 7). A client reads and changes only
// their own; the owner sets the per-item reminder switch; the assistant reads.

const client = new Hono<AppEnv>();
client.use('/notifications', requireClient);
client.use('/notifications/*', requireClient);
client.use('/reminders', requireClient);
const crpc = (c: Ctx, name: string, args: Record<string, unknown> = {}) =>
  c.get('deps').db.rpc<unknown>(name, { personId: c.get('person')!.id, ...args, now: nowIso(c) });
client.get('/notifications', handle(async (c) => send(c, api.notificationsResponse, await crpc(c, 'client_notifications'))));
client.post(
  '/notifications/read',
  handle(async (c) => send(c, api.notificationsResponse, await crpc(c, 'client_read_notifications', { notificationId: (await body(c, api.readNotificationsRequest)).notificationId ?? null }))),
);
client.get('/reminders', handle(async (c) => send(c, api.remindersSetting, await crpc(c, 'client_get_settings'))));
client.put(
  '/reminders',
  handle(async (c) => send(c, api.remindersSetting, await crpc(c, 'client_set_reminders', { on: (await body(c, api.setRemindersRequest)).on }))),
);

const admin = new Hono<AppEnv>();
admin.use('/overdue', requireAdmin, requireAal2);
admin.use('/reminders', requireAdmin, requireAal2);
const arpc = (c: Ctx, name: string, args: Record<string, unknown> = {}) =>
  c.get('deps').db.rpc<unknown>(name, { adminId: c.get('admin')!.id, ...args, now: nowIso(c) });
admin.get('/overdue', handle(async (c) => send(c, api.overdueResponse, await arpc(c, 'admin_overdue_items'))));
admin.get(
  '/reminders',
  handle(async (c) => send(c, api.reminderSettingsResponse, await arpc(c, 'admin_list_reminder_settings', { organizationId: c.req.query('organizationId') ?? null }))),
);
admin.post(
  '/reminders',
  requireOwner,
  handle(async (c) => send(c, api.reminderSettingsResponse, await arpc(c, 'admin_set_reminder_days', await body(c, api.setReminderDaysRequest)))),
);

export const notificationRoutes = { client, admin };
