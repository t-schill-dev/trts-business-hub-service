import { beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app';
import { setup } from './helpers';
import { freshDatabase, PgDb } from './pgDb';

// Every protected route is called as each kind of visitor. The point is not
// each route's own behavior (other test files cover that) but that no route
// was added without its door: new routes join this matrix automatically.

const OWNER = 'owner@trts.example';
const ASSISTANT = 'assistant@trts.example';
const CLIENT = 'dana@harbor.example';
const ID = '00000000-0000-4000-8000-0000000000aa';
const cookie = (email: string, aal: string) => ({ Cookie: `trts_session=tok:user-${email}:${aal}`, 'Content-Type': 'application/json' });

let ctx: ReturnType<typeof setup>;
let routes: { method: string; path: string }[];

beforeEach(async () => {
  const pg = await freshDatabase();
  await pg.query(`insert into portal.admins (id, email, role) values ($1, $2, 'owner'), ($3, $4, 'assistant')`, [
    '00000000-0000-4000-8000-000000000001', OWNER, '00000000-0000-4000-8000-000000000002', ASSISTANT,
  ]);
  ctx = setup({ db: new PgDb(pg) });
  ctx.directory.admins.push(
    { id: '00000000-0000-4000-8000-000000000001', authUserId: `user-${OWNER}`, email: OWNER, role: 'owner' },
    { id: '00000000-0000-4000-8000-000000000002', authUserId: `user-${ASSISTANT}`, email: ASSISTANT, role: 'assistant' },
  );
  ctx.directory.people.push({ id: '00000000-0000-4000-8000-000000000010', authUserId: `user-${CLIENT}`, email: CLIENT, organizationId: ID } as any);
  const seen = new Set<string>();
  routes = createApp(() => ctx.deps)
    .routes.filter((r) => r.method !== 'ALL' && r.path.startsWith('/api/') && /^\/api\/(admin|me)(\/|$)/.test(r.path))
    .map((r) => ({ method: r.method, path: r.path.replace(/:[A-Za-z]+(\{[^}]*\})?/g, ID).replace(/\/\*$/, '') }))
    .filter((r) => !seen.has(r.method + r.path) && seen.add(r.method + r.path));
});

const call = (r: { method: string; path: string }, headers: Record<string, string>) =>
  ctx.call(r.path, { method: r.method, headers, body: r.method === 'GET' ? undefined : '{}' });

describe('every protected route has its door', () => {
  it('finds the routes (guards against the matrix silently testing nothing)', () => {
    expect(routes.length).toBeGreaterThan(40);
    expect(routes.some((r) => r.path.startsWith('/api/admin/crm'))).toBe(true);
    expect(routes.some((r) => r.path.startsWith('/api/me'))).toBe(true);
  });

  it('nobody signed in: 401 on every route', async () => {
    for (const r of routes) {
      const res = await call(r, { 'Content-Type': 'application/json' });
      expect(res.status, `${r.method} ${r.path}`).toBe(401);
    }
  });

  it('a client never reaches a staff route (403)', async () => {
    for (const r of routes.filter((x) => x.path.startsWith('/api/admin'))) {
      const res = await call(r, cookie(CLIENT, 'aal1'));
      expect(res.status, `${r.method} ${r.path}`).toBe(403);
    }
  });

  it('staff without the authenticator code (aal1) only reach the sign-in setup routes', async () => {
    for (const r of routes.filter((x) => x.path.startsWith('/api/admin') && !x.path.startsWith('/api/admin/mfa') && x.path !== '/api/admin/recovery/use')) {
      for (const who of [OWNER, ASSISTANT]) {
        const res = await call(r, cookie(who, 'aal1'));
        expect(res.status, `${who} ${r.method} ${r.path}`).toBe(403);
      }
    }
  });

  it('staff never reach the client-only routes (403)', async () => {
    for (const r of routes.filter((x) => /^\/api\/me\/(overview|steps)/.test(x.path))) {
      const res = await call(r, cookie(OWNER, 'aal2'));
      expect(res.status, `${r.method} ${r.path}`).toBe(403);
    }
  });

  it('the assistant never changes the CRM: every write under /api/admin/crm is refused', async () => {
    const allowed = new Set<string>();
    const writes = routes.filter((r) => r.method !== 'GET' && r.path.startsWith('/api/admin/crm'));
    expect(writes.length).toBeGreaterThan(5);
    const got: string[] = [];
    for (const r of writes) {
      const res = await call(r, cookie(ASSISTANT, 'aal2'));
      if (res.status !== 403 && res.status < 500) got.push(`${r.method} ${r.path} ${res.status}`);
      expect(res.status, `${r.method} ${r.path}`).toBeLessThan(500);
    }
    expect(got.filter((g) => !allowed.has(g))).toEqual([]);
  });

  it('the assistant never changes who is staff', async () => {
    const writes = routes.filter(
      (r) => r.method !== 'GET' && /^\/api\/admin\/staff/.test(r.path),
    );
    expect(writes.length).toBeGreaterThan(0);
    for (const r of writes) {
      const res = await call(r, cookie(ASSISTANT, 'aal2'));
      // An empty body may fail validation (400) before the owner check; either way nothing changes.
      expect([400, 403, 404], `${r.method} ${r.path}`).toContain(res.status);
    }
  });
});
