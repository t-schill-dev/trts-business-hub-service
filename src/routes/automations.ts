import { Hono } from 'hono';
import type { AppEnv } from '../app';
import { requireAal2, requireAdmin, requireOwner } from '../middleware';
import { body, handle, nowIso, pathId, send, type Ctx } from '../lib/http';
import * as api from '../contract';

// Automations (simple WHEN / THEN rules). Everyone on staff can read the screen; only the owner changes anything.
// A new rule starts Off. Emails go out from the 5-minute schedule (src/lib/automations.ts), never from here.

const admin = new Hono<AppEnv>();
admin.use('/automations', requireAdmin, requireAal2);
admin.use('/automations/*', requireAdmin, requireAal2);
admin.use('/clients/:id/do-not-contact', requireAdmin, requireAal2);
const rpc = (c: Ctx, name: string, args: Record<string, unknown> = {}) =>
  c.get('deps').db.rpc<unknown>(name, { adminId: c.get('admin')!.id, ...args, now: nowIso(c) });
const screen = (c: Ctx, name: string, args: Record<string, unknown> = {}, status: 200 | 201 = 200) => async () => send(c, api.automationsResponse, await rpc(c, name, args), status);

admin.get('/automations', handle(async (c) => screen(c, 'admin_automations')()));
admin.post('/automations/paused', requireOwner, handle(async (c) => screen(c, 'admin_set_automations_paused', await body(c, api.setAutomationsPausedRequest))()));
admin.post('/automations/lost-keep-days', requireOwner, handle(async (c) => screen(c, 'admin_set_lost_keep_days', await body(c, api.setLostKeepDaysRequest))()));
admin.post('/automations/rules', requireOwner, handle(async (c) => screen(c, 'admin_save_automation_rule', await body(c, api.saveAutomationRuleRequest), 201)()));
admin.put('/automations/rules/:id', requireOwner, handle(async (c) => screen(c, 'admin_save_automation_rule', { ...(await body(c, api.saveAutomationRuleRequest)), id: pathId(c) })()));
admin.post('/automations/rules/:id/enabled', requireOwner, handle(async (c) => screen(c, 'admin_set_automation_enabled', { ...(await body(c, api.setAutomationEnabledRequest)), id: pathId(c) })()));
admin.delete('/automations/rules/:id', requireOwner, handle(async (c) => screen(c, 'admin_archive_automation_rule', { id: pathId(c) })()));
admin.post('/automations/templates', requireOwner, handle(async (c) => screen(c, 'admin_save_automation_template', await body(c, api.saveAutomationTemplateRequest), 201)()));
admin.put('/automations/templates/:id', requireOwner, handle(async (c) => screen(c, 'admin_save_automation_template', { ...(await body(c, api.saveAutomationTemplateRequest)), id: pathId(c) })()));
admin.delete('/automations/templates/:id', requireOwner, handle(async (c) => screen(c, 'admin_archive_automation_template', { id: pathId(c) })()));
admin.get(
  '/clients/:id/do-not-contact',
  handle(async (c) => {
    const r = await rpc(c, 'admin_get_do_not_contact', { organizationId: pathId(c) });
    return r ? send(c, api.doNotContactResponse, r) : c.json({ error: 'not_found' }, 404);
  }),
);
admin.post(
  '/clients/:id/do-not-contact',
  requireOwner,
  handle(async (c) => send(c, api.doNotContactResponse, await rpc(c, 'admin_set_do_not_contact', { organizationId: pathId(c), value: (await body(c, api.setDoNotContactRequest)).value }))),
);

export const automationRoutes = { admin };
