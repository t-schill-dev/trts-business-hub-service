import { beforeEach, describe, expect, it } from 'vitest';
import { setup } from './helpers';
import { freshDatabase, PgDb } from './pgDb';
import type { PGlite } from '@electric-sql/pglite';

const OWNER = 'owner@trts.example';
const ASSISTANT = 'assistant@trts.example';
const OWNER_ID = '00000000-0000-4000-8000-000000000001';
const ASSISTANT_ID = '00000000-0000-4000-8000-000000000002';
const asStaff = (email: string, aal = 'aal2') => ({ Cookie: `trts_session=tok:user-${email}:${aal}` });
const json = { 'Content-Type': 'application/json' };

let pg: PGlite;
let ctx: ReturnType<typeof setup>;

beforeEach(async () => {
  pg = await freshDatabase();
  await pg.query(`insert into portal.admins (id, email, role) values ($1, $2, 'owner'), ($3, $4, 'assistant')`, [
    OWNER_ID, OWNER, ASSISTANT_ID, ASSISTANT,
  ]);
  ctx = setup({ db: new PgDb(pg) });
  ctx.directory.admins.push(
    { id: OWNER_ID, authUserId: `user-${OWNER}`, email: OWNER, role: 'owner' },
    { id: ASSISTANT_ID, authUserId: `user-${ASSISTANT}`, email: ASSISTANT, role: 'assistant' },
  );
  ctx.auth.verifiedFactors.set(`user-${OWNER}`, 'f1');
  ctx.auth.verifiedFactors.set(`user-${ASSISTANT}`, 'f2');
});

const post = (path: string, who: string, body: unknown) =>
  ctx.call(`/api/admin/crm${path}`, { method: 'POST', headers: { ...asStaff(who), ...json }, body: JSON.stringify(body) });

async function addLead(organizationName: string, email: string, contactName = 'Sam') {
  const r = await post('/leads', OWNER, { organizationName, contactName, email, origin: 'inbound', tags: [], force: true }); // force: these tests make look-alike records on purpose
  expect(r.status).toBe(201);
  return ((await r.json()) as any).organizationId as string;
}

describe('contacts: edit, duplicates, merge', () => {
  it('the owner edits the record name, source and origin; the assistant cannot', async () => {
    const id = await addLead('Pine Camp', 'sam@pine.example');
    const denied = await post(`/contacts/${id}/organization`, ASSISTANT, { name: 'X', source: '', origin: null });
    expect(denied.status).toBe(403);
    const ok = await post(`/contacts/${id}/organization`, OWNER, { name: 'Pine Camp Inc', source: 'Event', origin: 'outbound' });
    expect(ok.status).toBe(200);
    const rec = (await (await ctx.call(`/api/admin/crm/contacts/${id}`, { headers: asStaff(OWNER) })).json()) as any;
    expect(rec.organization).toMatchObject({ name: 'Pine Camp Inc', source: 'Event', origin: 'outbound' });
  });

  it('warns about a possible duplicate by company name and work email domain, not by free mail', async () => {
    await addLead('Pine Camp', 'sam@pine.example');
    const r = await post('/duplicates', OWNER, { name: 'pine camp inc', emails: ['new@pine.example'] });
    expect(r.status).toBe(200);
    const m = ((await r.json()) as any).matches;
    expect(m).toHaveLength(1);
    expect(m[0].reasons).toEqual(expect.arrayContaining(['same_name', 'same_domain']));
    const none = (await (await post('/duplicates', OWNER, { name: 'Other Co', emails: ['x@gmail.com'] })).json()) as any;
    expect(none.matches).toEqual([]);
  });

  it('the owner merges a record into another; the assistant cannot', async () => {
    const keep = await addLead('Pine Camp', 'sam@pine.example');
    const gone = await addLead('Pine Camp Inc', 'dana@pine.example', 'Dana');
    expect((await post(`/contacts/${keep}/merge`, ASSISTANT, { mergeId: gone })).status).toBe(403);
    const r = await post(`/contacts/${keep}/merge`, OWNER, { mergeId: gone });
    expect(r.status).toBe(200);
    const rec = (await (await ctx.call(`/api/admin/crm/contacts/${keep}`, { headers: asStaff(OWNER) })).json()) as any;
    expect(rec.contacts.map((c: any) => c.name).sort()).toEqual(['Dana', 'Sam']);
    expect(rec.contacts.length).toBe(2);
    expect(rec.contacts.filter((c: any) => c.isMain)).toHaveLength(1);
  });

  it('refuses to merge a record into itself', async () => {
    const keep = await addLead('Pine Camp', 'sam@pine.example');
    const r = await post(`/contacts/${keep}/merge`, OWNER, { mergeId: keep });
    expect(r.status).toBe(409);
    expect(((await r.json()) as any).error).toBe('same_organization');
  });
});
