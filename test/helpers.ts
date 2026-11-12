import { createApp, type Deps } from '../src/app';
import type { AuthClient, AuthTokens, TotpEnrollment } from '../src/lib/supabaseAuth';
import type {
  AdminRecord,
  Directory,
  LogEvent,
  PersonRecord,
  Subject,
} from '../src/lib/directory';
import type { Session } from '../src/env';

export class FakeDirectory implements Directory {
  people: PersonRecord[] = [];
  admins: AdminRecord[] = [];
  inactive = new Set<string>(); // ids of removed people/admins
  logs: { event: LogEvent; subject: Subject; at: Date }[] = [];
  constructor(private clock: () => Date) {}

  async findActivePersonByEmail(email: string) {
    return this.people.find((p) => p.email === email && !this.inactive.has(p.id)) ?? null;
  }
  async findActiveAdminByEmail(email: string) {
    return this.admins.find((a) => a.email === email && !this.inactive.has(a.id)) ?? null;
  }
  async findActivePersonByAuthUser(id: string) {
    return this.people.find((p) => p.authUserId === id && !this.inactive.has(p.id)) ?? null;
  }
  async findActiveAdminByAuthUser(id: string) {
    return this.admins.find((a) => a.authUserId === id && !this.inactive.has(a.id)) ?? null;
  }
  async linkAuthUser(kind: 'person' | 'admin', id: string, authUserId: string) {
    const list = kind === 'person' ? this.people : this.admins;
    const row = list.find((r) => r.id === id);
    if (row) row.authUserId = authUserId;
  }
  async countCodeRequestsSince(subject: Subject, since: Date) {
    return this.logs.filter(
      (l) =>
        (l.event === 'code_requested' || l.event === 'code_refused_cap') &&
        l.subject.personId === subject.personId &&
        l.subject.adminId === subject.adminId &&
        l.at >= since,
    ).length;
  }
  async log(event: LogEvent, subject: Subject) {
    this.logs.push({ event, subject, at: this.clock() });
  }
}

export class FakeAuth implements AuthClient {
  sent: string[] = [];
  /** email -> accepted code */
  codes = new Map<string, string>();
  async sendCode(email: string) {
    this.sent.push(email);
  }
  async verifyCode(email: string, code: string): Promise<AuthTokens | null> {
    if (this.codes.get(email) !== code) return null;
    return {
      accessToken: `tok:user-${email}:aal1`,
      refreshToken: `refresh-${email}`,
      authUserId: `user-${email}`,
      email,
      expiresIn: 3600,
    };
  }
  async refresh(refreshToken: string): Promise<AuthTokens | null> {
    const email = refreshToken.replace('refresh-', '');
    return this.verifyCode(email, this.codes.get(email) ?? '');
  }
  async signOutEverywhere() {}

  /** authUserId -> confirmed factor id */
  verifiedFactors = new Map<string, string>();
  enrolled: string[] = [];
  totpCode = '123456';
  private userOf = (accessToken: string) => /^tok:(user-[^:]+):/.exec(accessToken)?.[1] ?? '';
  async getVerifiedTotpFactor(accessToken: string) {
    return this.verifiedFactors.get(this.userOf(accessToken)) ?? null;
  }
  async enrollTotp(accessToken: string): Promise<TotpEnrollment> {
    this.enrolled.push(this.userOf(accessToken));
    return { factorId: 'factor-1', qrCode: 'data:image/svg+xml;utf8,qr', secret: 'SECRET' };
  }
  async verifyTotp(accessToken: string, factorId: string, code: string): Promise<AuthTokens | null> {
    if (code !== this.totpCode) return null;
    const user = this.userOf(accessToken);
    this.verifiedFactors.set(user, factorId);
    return {
      accessToken: `tok:${user}:aal2`,
      refreshToken: `refresh-${user}`,
      authUserId: user,
      email: user.replace('user-', ''),
      expiresIn: 3600,
    };
  }
}

/** tokens look like "tok:<authUserId>:<aal>" in tests */
export const verifyToken = async (token: string): Promise<Session | null> => {
  const m = /^tok:(user-(.+)):(aal1|aal2)$/.exec(token);
  if (!m) return null;
  return { authUserId: m[1]!, email: m[2]!, aal: m[3] as 'aal1' | 'aal2' };
};

export function setup() {
  let current = new Date('2026-11-12T15:00:00Z');
  const clock = () => current;
  const directory = new FakeDirectory(clock);
  const auth = new FakeAuth();
  const deps: Deps = { auth, directory, verifyToken, now: clock };
  const app = createApp(() => deps);
  const env = {
    ENVIRONMENT: 'local',
    SUPABASE_URL: 'https://example.invalid',
    SUPABASE_ANON_KEY: 'anon',
    SUPABASE_SERVICE_KEY: 'service',
  };
  const call = (path: string, init: RequestInit = {}) =>
    app.request(path, init, env);
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    call(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
  return {
    directory,
    auth,
    call,
    post,
    advance: (ms: number) => {
      current = new Date(current.getTime() + ms);
    },
  };
}

export const alice: PersonRecord = {
  id: 'p1',
  organizationId: 'o1',
  authUserId: null,
  email: 'alice@client-a.example',
  displayName: 'Alice',
  role: 'approver',
};

/** Read every Set-Cookie header (Headers.getSetCookie is missing from the Workers typings). */
export const setCookies = (res: Response): string[] =>
  (res.headers as unknown as { getSetCookie(): string[] }).getSetCookie();
