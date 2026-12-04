import { afterEach, describe, expect, it, vi } from 'vitest';
import { SupabaseRestDirectory } from '../src/lib/directory';

// The directory asks the database on every request, so the filter below is what
// ends access the moment a client is archived.
describe('a person of an archived client has no access', () => {
  afterEach(() => vi.unstubAllGlobals());

  const asked = async (run: (d: SupabaseRestDirectory) => Promise<unknown>, rows: unknown[]) => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify(rows), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const result = await run(new SupabaseRestDirectory('https://db.test', 'key'));
    return { url: String((fetchMock.mock.calls[0] as unknown[])[0]), result };
  };

  it('sign-in by email only finds people whose organization is active', async () => {
    const { url, result } = await asked((d) => d.findActivePersonByEmail('a@client.example'), []);
    expect(decodeURIComponent(url)).toContain('organizations!inner(active)');
    expect(url).toContain('organizations.active=is.true');
    expect(result).toBeNull();
  });

  it('a signed-in session is checked the same way on each request', async () => {
    const { url } = await asked((d) => d.findActivePersonByAuthUser('user-1'), []);
    expect(url).toContain('organizations.active=is.true');
  });

  it('a person of an active client is still found', async () => {
    const row = { id: 'p1', organization_id: 'o1', auth_user_id: 'u1', email: 'a@client.example', display_name: 'Alice', organizations: { active: true } };
    const { result } = await asked((d) => d.findActivePersonByAuthUser('u1'), [row]);
    expect(result).toMatchObject({ id: 'p1', organizationId: 'o1' });
  });
});
