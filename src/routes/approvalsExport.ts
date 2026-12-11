import { Hono } from 'hono';
import type { AppEnv } from '../app';
import { requireAal2, requireAdmin, requireOwner } from '../middleware';
import { handle, nowIso, pathId } from '../lib/http';
import { checked } from '../lib/validate';
import { toCsv } from '../lib/csv';
import { tableToPdf } from '../lib/pdf';
import * as api from '../contract';

// Approval record export (R38): the owner downloads one client's approvals, change requests and activity
// log as CSV or PDF (same rows). The database writes each export to the activity log. Owner only.

const admin = new Hono<AppEnv>();
admin.use('/clients/:id/approvals.csv', requireAdmin, requireAal2, requireOwner);
admin.use('/clients/:id/approvals.pdf', requireAdmin, requireAal2, requireOwner);
admin.get(
  '/clients/:id/approvals.csv',
  handle(async (c) => {
    const data = checked(
      api.approvalExportResponse,
      await c.get('deps').db.rpc<unknown>('admin_export_approvals', { adminId: c.get('admin')!.id, organizationId: pathId(c), now: nowIso(c) }),
    );
    const csv = toCsv(
      ['Section', 'When', 'Who', 'What', 'Round', 'Result', 'Shown', 'Note'],
      data.rows.map((r) => [r.section, r.when, r.who, r.what, r.round, r.result, r.shown, r.note]),
    );
    return new Response(csv, {
      status: 200,
      headers: {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': 'attachment; filename="approvals.csv"',
        'Cache-Control': 'no-store',
      },
    });
  }),
);

admin.get(
  '/clients/:id/approvals.pdf',
  handle(async (c) => {
    const data = checked(
      api.approvalExportResponse,
      await c.get('deps').db.rpc<unknown>('admin_export_approvals', { adminId: c.get('admin')!.id, organizationId: pathId(c), now: nowIso(c) }),
    );
    const pdf = tableToPdf({
      title: 'Approval record',
      subtitle: `${data.organizationName}, exported ${nowIso(c).slice(0, 10)}`,
      header: ['Section', 'When', 'Who', 'What', 'Round', 'Result', 'Shown', 'Note'],
      widths: [8, 12, 13, 20, 5, 9, 14, 24],
      rows: data.rows.map((r) => [r.section, r.when, r.who, r.what, r.round, r.result, r.shown, r.note]),
    });
    return new Response(pdf, {
      status: 200,
      headers: {
        'Content-Type': 'application/pdf',
        'Content-Disposition': 'attachment; filename="approvals.pdf"',
        'Cache-Control': 'no-store',
      },
    });
  }),
);

export const approvalsExportRoutes = { admin };
