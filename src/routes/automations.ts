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
admin.use('/follow-up-timing', requireAdmin, requireAal2);
admin.use('/follow-up-timing/*', requireAdmin, requireAal2);
admin.use('/clients/:id/follow-up', requireAdmin, requireAal2);
admin.use('/clients/:id/follow-up/*', requireAdmin, requireAal2);
admin.use('/clients/:id/call-missed', requireAdmin, requireAal2);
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


// Follow-up timing: the defaults (Settings), and one contact's own numbers. Staff read; only the owner changes.
const timingKey = (c: Ctx) => {
  const k = api.followUpKey.safeParse(c.req.param('key'));
  return k.success ? k.data : null;
};
admin.get('/follow-up-timing', handle(async (c) => send(c, api.followUpScreenResponse, await rpc(c, 'admin_follow_up_timing'))));
admin.post('/follow-up-timing', requireOwner, handle(async (c) => send(c, api.followUpScreenResponse, await rpc(c, 'admin_add_follow_up_timing', await body(c, api.addFollowUpTimingRequest)))));
admin.delete(
  '/follow-up-timing/:key',
  requireOwner,
  handle(async (c) => {
    const key = timingKey(c);
    if (!key) return c.json({ error: 'not_found' }, 404);
    return send(c, api.followUpScreenResponse, await rpc(c, 'admin_delete_follow_up_timing', { key }));
  }),
);
admin.put(
  '/follow-up-timing/:key',
  requireOwner,
  handle(async (c) => {
    const key = timingKey(c);
    if (!key) return c.json({ error: 'not_found' }, 404);
    return send(c, api.followUpScreenResponse, await rpc(c, 'admin_set_follow_up_default', { key, ...(await body(c, api.setFollowUpDefaultRequest)) }));
  }),
);
admin.post(
  '/follow-up-timing/:key/reset',
  requireOwner,
  handle(async (c) => {
    const key = timingKey(c);
    if (!key) return c.json({ error: 'not_found' }, 404);
    return send(c, api.followUpScreenResponse, await rpc(c, 'admin_reset_follow_up_default', { key }));
  }),
);
admin.post('/follow-up-timing/reset-all-contacts', requireOwner, handle(async (c) => send(c, api.followUpScreenResponse, await rpc(c, 'admin_reset_all_follow_up'))));
admin.get('/clients/:id/follow-up', handle(async (c) => send(c, api.contactFollowUpCard, await rpc(c, 'admin_contact_follow_up', { organizationId: pathId(c) }))));
admin.put(
  '/clients/:id/follow-up/:key',
  requireOwner,
  handle(async (c) => {
    const key = timingKey(c);
    if (!key) return c.json({ error: 'not_found' }, 404);
    return send(c, api.contactFollowUpCard, await rpc(c, 'admin_set_contact_follow_up', { organizationId: pathId(c), key, ...(await body(c, api.setContactFollowUpRequest)) }));
  }),
);
admin.delete(
  '/clients/:id/follow-up/:key',
  requireOwner,
  handle(async (c) => {
    const key = timingKey(c);
    if (!key) return c.json({ error: 'not_found' }, 404);
    return send(c, api.contactFollowUpCard, await rpc(c, 'admin_reset_contact_follow_up', { organizationId: pathId(c), key }));
  }),
);
admin.delete('/clients/:id/follow-up', requireOwner, handle(async (c) => send(c, api.contactFollowUpCard, await rpc(c, 'admin_reset_contact_follow_up', { organizationId: pathId(c) }))));
admin.post('/clients/:id/call-missed', requireOwner, handle(async (c) => send(c, api.callMissedResponse, await rpc(c, 'admin_mark_call_missed', { organizationId: pathId(c) }))));

export const automationRoutes = { admin };
