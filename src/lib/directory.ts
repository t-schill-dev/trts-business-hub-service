// The Directory is the only code that knows how people and admins are stored.
// The API never trusts roles or organizations sent by the browser: it looks
// them up here from the database record (authoritative).

export interface PersonRecord {
  id: string;
  organizationId: string;
  authUserId: string | null;
  email: string;
  displayName: string;
}

export type StaffRole = 'owner' | 'assistant';

export interface AdminRecord {
  id: string;
  authUserId: string | null;
  email: string;
  /** Missing counts as owner (the first staff account is the owner). */
  role?: StaffRole;
}

export type LogEvent =
  | 'code_requested'
  | 'code_refused_cap'
  | 'signed_in'
  | 'signed_out'
  | 'signed_out_idle'
  | 'code_failed';

export interface Subject {
  personId?: string;
  adminId?: string;
  organizationId?: string;
}

export interface Directory {
  /** Active person with this (lowercase) email, or null. */
  findActivePersonByEmail(email: string): Promise<PersonRecord | null>;
  findActiveAdminByEmail(email: string): Promise<AdminRecord | null>;
  findActivePersonByAuthUser(authUserId: string): Promise<PersonRecord | null>;
  findActiveAdminByAuthUser(authUserId: string): Promise<AdminRecord | null>;
  /** First sign-in: remember which Supabase user belongs to this person/admin. */
  linkAuthUser(kind: 'person' | 'admin', id: string, authUserId: string): Promise<void>;
  /** Code requests (allowed or refused) for this subject since `since`. */
  countCodeRequestsSince(subject: Subject, since: Date): Promise<number>;
  /** Wrong sign-in codes for this account since its latest code request. */
  wrongCodesSinceLastRequest(subject: Subject): Promise<number>;
  log(event: LogEvent, subject: Subject): Promise<void>;
  /** Is this person the named approver of an open project? */
  isApprover(personId: string): Promise<boolean>;
}

/**
 * Directory backed by Supabase's REST interface using the service key, on the
 * "portal" schema. anon/authenticated have no grants on that schema (see
 * migration 0002), so the browser cannot read these tables even though the
 * schema is reachable by the service key. Phase 0 checks whether a direct
 * connection through Hyperdrive is available on the free plan; if so this
 * class is replaced and the rest of the API does not change.
 */
export class SupabaseRestDirectory implements Directory {
  constructor(
    private readonly url: string,
    private readonly serviceKey: string,
  ) {}

  private async request<T>(
    method: string,
    path: string,
    body?: unknown,
    extra: Record<string, string> = {},
  ): Promise<T> {
    const res = await fetch(`${this.url}/rest/v1/${path}`, {
      method,
      headers: {
        apikey: this.serviceKey,
        Authorization: `Bearer ${this.serviceKey}`,
        'Content-Type': 'application/json',
        'Accept-Profile': 'portal',
        'Content-Profile': 'portal',
        ...extra,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!res.ok) {
      // Status only. Never include request bodies, emails or keys in errors.
      throw new Error(`directory request failed: ${method} ${path.split('?')[0]} -> ${res.status}`);
    }
    if (res.status === 204) return undefined as T;
    const text = await res.text();
    return (text ? JSON.parse(text) : undefined) as T;
  }

  private async one<T>(path: string): Promise<T | null> {
    const rows = await this.request<T[]>('GET', `${path}&limit=1`);
    return rows[0] ?? null;
  }

  private toPerson(r: Record<string, unknown>): PersonRecord {
    return {
      id: String(r.id),
      organizationId: String(r.organization_id),
      authUserId: (r.auth_user_id as string | null) ?? null,
      email: String(r.email),
      displayName: String(r.display_name ?? ''),
    };
  }

  // A person of an archived client has no access: the organization must be active (yes/no flag).
  // Checked on every request, so archiving ends a signed-in session on its next click.
  async findActivePersonByEmail(email: string) {
    const r = await this.one<Record<string, unknown>>(
      `people?select=*,organizations!inner(active)&organizations.active=is.true&active=eq.true&invited_at=not.is.null&email=eq.${encodeURIComponent(email)}`,
    );
    return r ? this.toPerson(r) : null;
  }

  async findActivePersonByAuthUser(authUserId: string) {
    const r = await this.one<Record<string, unknown>>(
      `people?select=*,organizations!inner(active)&organizations.active=is.true&active=eq.true&invited_at=not.is.null&auth_user_id=eq.${encodeURIComponent(authUserId)}`,
    );
    return r ? this.toPerson(r) : null;
  }

  async findActiveAdminByEmail(email: string) {
    const r = await this.one<Record<string, unknown>>(
      `admins?select=*&active=eq.true&email=eq.${encodeURIComponent(email)}`,
    );
    return r
      ? {
          id: String(r.id),
          authUserId: (r.auth_user_id as string | null) ?? null,
          email: String(r.email),
          role: r.role === 'assistant' ? ('assistant' as const) : ('owner' as const),
        }
      : null;
  }

  async findActiveAdminByAuthUser(authUserId: string) {
    const r = await this.one<Record<string, unknown>>(
      `admins?select=*&active=eq.true&auth_user_id=eq.${encodeURIComponent(authUserId)}`,
    );
    return r
      ? {
          id: String(r.id),
          authUserId: (r.auth_user_id as string | null) ?? null,
          email: String(r.email),
          role: r.role === 'assistant' ? ('assistant' as const) : ('owner' as const),
        }
      : null;
  }

  async linkAuthUser(kind: 'person' | 'admin', id: string, authUserId: string) {
    const table = kind === 'person' ? 'people' : 'admins';
    await this.request('PATCH', `${table}?id=eq.${encodeURIComponent(id)}`, { auth_user_id: authUserId });
  }

  async countCodeRequestsSince(subject: Subject, since: Date) {
    const who = subject.personId
      ? `person_id=eq.${encodeURIComponent(subject.personId)}`
      : `admin_id=eq.${encodeURIComponent(subject.adminId ?? '')}`;
    const rows = await this.request<unknown[]>(
      'GET',
      `sign_in_log?select=id&${who}&event=in.(code_requested,code_refused_cap)&created_at=gte.${encodeURIComponent(since.toISOString())}`,
    );
    return rows.length;
  }

  async wrongCodesSinceLastRequest(subject: Subject) {
    const who = subject.personId
      ? `person_id=eq.${encodeURIComponent(subject.personId)}`
      : `admin_id=eq.${encodeURIComponent(subject.adminId ?? '')}`;
    const last = await this.request<{ created_at: string }[]>(
      'GET',
      `sign_in_log?select=created_at&${who}&event=eq.code_requested&order=created_at.desc&limit=1`,
    );
    const since = last[0]?.created_at ? `&created_at=gte.${encodeURIComponent(last[0].created_at)}` : '';
    const rows = await this.request<unknown[]>('GET', `sign_in_log?select=id&${who}&event=eq.code_failed${since}&limit=50`);
    return rows.length;
  }

  async log(event: LogEvent, subject: Subject) {
    await this.request('POST', 'sign_in_log', {
      event,
      person_id: subject.personId ?? null,
      admin_id: subject.adminId ?? null,
      organization_id: subject.organizationId ?? null,
    }, { Prefer: 'return=minimal' });
  }

  async isApprover(personId: string) {
    const r = await this.one<Record<string, unknown>>(
      `projects?select=id&phase=neq.closed&approver_person_id=eq.${encodeURIComponent(personId)}`,
    );
    return r !== null;
  }
}
