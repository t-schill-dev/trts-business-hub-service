import { Hono } from 'hono';
import type { AppEnv } from '../app';
import { requireAal2, requireAdmin, requireOwner } from '../middleware';
import { body, handle, nowIso, pathId, send, type Ctx } from '../lib/http';
import * as api from '../contract';

// Marketing, Stage A: the list of the business's social accounts. The owner edits; the assistant reads.
// Nothing here calls Instagram, Facebook or LinkedIn.

const admin = new Hono<AppEnv>();
admin.use('/marketing/*', requireAdmin, requireAal2);
const rpc = (c: Ctx, name: string, args: Record<string, unknown>) =>
  c.get('deps').db.rpc<unknown>(name, { adminId: c.get('admin')!.id, ...args, now: nowIso(c) });

admin.get(
  '/marketing/accounts',
  handle(async (c) => send(c, api.marketingAccountsResponse, { accounts: await rpc(c, 'marketing_list_accounts', {}) })),
);
admin.post(
  '/marketing/accounts',
  requireOwner,
  handle(async (c) => send(c, api.marketingAccount, await rpc(c, 'marketing_save_account', await body(c, api.saveMarketingAccountRequest)), 201)),
);
admin.put(
  '/marketing/accounts/:id',
  requireOwner,
  handle(async (c) => send(c, api.marketingAccount, await rpc(c, 'marketing_save_account', { id: pathId(c), ...(await body(c, api.saveMarketingAccountRequest)) }))),
);
admin.delete(
  '/marketing/accounts/:id',
  requireOwner,
  handle(async (c) => {
    await rpc(c, 'marketing_remove_account', { id: pathId(c) });
    return send(c, api.okResponse, { ok: true });
  }),
);

export const marketingRoutes = { admin };
