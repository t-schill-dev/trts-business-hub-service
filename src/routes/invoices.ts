import { Hono } from 'hono';
import type { AppEnv } from '../app';
import { requireAal2, requireAdmin, requireClient, requireOwner } from '../middleware';
import { body, handle, nowIso, pathId, send, type Ctx } from '../lib/http';
import * as api from '../contract';

// Invoices (Phase 6a): the owner lists, adds and updates them; the assistant can read the list; a client
// sees only the sent and paid invoices of their own organization. Nothing here takes a payment.

const personId = (c: Ctx) => c.get('person')!.id;
const adminId = (c: Ctx) => c.get('admin')!.id;

const client = new Hono<AppEnv>();
client.use('/invoices', requireClient);
client.get(
  '/invoices',
  handle(async (c) => send(c, api.clientInvoicesResponse, await c.get('deps').db.rpc<unknown>('client_list_invoices', { personId: personId(c), now: nowIso(c) }))),
);

const admin = new Hono<AppEnv>();
admin.use('/invoices', requireAdmin, requireAal2);
admin.use('/invoices/*', requireAdmin, requireAal2);
admin.use('/projects/:id/invoices', requireAdmin, requireAal2);
admin.get(
  '/invoices',
  handle(async (c) => {
    const organizationId = c.req.query('organizationId') ?? null;
    return send(c, api.invoicesResponse, await c.get('deps').db.rpc<unknown>('admin_list_invoices', { adminId: adminId(c), organizationId, now: nowIso(c) }));
  }),
);
const rpc = (c: Ctx, name: string, args: Record<string, unknown>) =>
  c.get('deps').db.rpc<unknown>(name, { adminId: adminId(c), ...args, now: nowIso(c) });

admin.post(
  '/projects/:id/invoices',
  requireOwner,
  handle(async (c) => send(c, api.invoiceRecord, await rpc(c, 'admin_add_invoice', { projectId: pathId(c), ...(await body(c, api.addInvoiceRequest)) }), 201)),
);
admin.patch(
  '/invoices/:id',
  requireOwner,
  handle(async (c) => send(c, api.invoiceRecord, await rpc(c, 'admin_update_invoice', { invoiceId: pathId(c), ...(await body(c, api.updateInvoiceRequest)) }))),
);
admin.post(
  '/invoices/:id/status',
  requireOwner,
  handle(async (c) => send(c, api.invoiceRecord, await rpc(c, 'admin_set_invoice_status', { invoiceId: pathId(c), ...(await body(c, api.setInvoiceStatusRequest)) }))),
);
admin.delete(
  '/invoices/:id',
  requireOwner,
  handle(async (c) => {
    await rpc(c, 'admin_remove_invoice', { invoiceId: pathId(c) });
    return send(c, api.okResponse, { ok: true });
  }),
);

export const invoiceRoutes = { client, admin };
