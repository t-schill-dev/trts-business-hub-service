import { Hono } from 'hono';
import type { AppEnv } from '../app';
import { requireAal2, requireAdmin, requireOwner } from '../middleware';
import { handle, nowIso } from '../lib/http';
import { checked } from '../lib/validate';
import { toCsv } from '../lib/csv';
import * as api from '../contract';

// Reports: the owner downloads a CSV built when asked, never stored. The database function checks the
// owner again, caps the rows at 10,000, leaves out private notes, and writes one activity-log row.

const admin = new Hono<AppEnv>();
admin.use('/reports/*', requireAdmin, requireAal2, requireOwner);
admin.get(
  '/reports/:file',
  handle(async (c) => {
    const file = c.req.param('file') ?? '';
    const name = file.endsWith('.csv') ? file.slice(0, -4) : '';
    const known = (api.REPORT_NAMES as readonly string[]).includes(name);
    if (!known) return c.json({ error: 'not_found' }, 404);
    const q = api.reportQuery.safeParse(Object.fromEntries(new URL(c.req.url).searchParams));
    if (!q.success) return c.json({ error: 'invalid_input' }, 400);
    const data = checked(
      api.reportResult,
      await c.get('deps').db.rpc<unknown>('admin_report', { adminId: c.get('admin')!.id, name, ...q.data, now: nowIso(c) }),
    );
    return new Response(toCsv(data.columns, data.rows), {
      status: 200,
      headers: {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="trts-${name.replace(/_/g, '-')}-${nowIso(c).slice(0, 10)}.csv"`,
        'Cache-Control': 'no-store',
      },
    });
  }),
);

export const reportRoutes = { admin };
