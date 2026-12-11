import { createApp, type Deps } from '../src/app';
import { NameTakenError, type AuthClient, type AuthenticatorInfo, type AuthTokens, type TotpEnrollment } from '../src/lib/supabaseAuth';
import type {
  AdminRecord,
  Directory,
  LogEvent,
  PersonRecord,
  Subject,
} from '../src/lib/directory';
import type { Bindings, Session } from '../src/env';
import type { Db } from '../src/lib/db';
import type { Storage } from '../src/lib/storage';
import type { AutomationEmail, DecisionAlertEmail, LeadAlertEmail, Mailer, NoticeEmail, TeamAlertEmail, WelcomeEmail } from '../src/lib/mailer';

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
  async wrongCodesSinceLastRequest(subject: Subject) {
    const mine = this.logs.filter((l) => l.subject.personId === subject.personId && l.subject.adminId === subject.adminId);
    // Counted by order in the log (the test clock does not move between calls).
    const lastRequest = mine.map((l) => l.event).lastIndexOf('code_requested');
    return mine.filter((l, i) => l.event === 'code_failed' && i > lastRequest).length;
  }
  async log(event: LogEvent, subject: Subject) {
    this.logs.push({ event, subject, at: this.clock() });
  }
  approvers = new Set<string>();
  async isApprover(personId: string) {
    return this.approvers.has(personId);
  }
}

/** In-memory file storage: tests put bytes in `objects` the way the browser would. */
export class FakeStorage implements Storage {
  objects = new Map<string, Uint8Array>();
  async uploadUrl(key: string) {
    return `https://r2.test/up/${key}`;
  }
  async downloadUrl(key: string, name: string) {
    return `https://r2.test/down/${key}?name=${encodeURIComponent(name)}`;
  }
  async inspect(key: string, headBytes: number) {
    const o = this.objects.get(key);
    return o ? { size: o.length, head: o.slice(0, headBytes) } : null;
  }
  async remove(key: string) {
    this.objects.delete(key);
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
  users = new Set<string>();
  async ensureUser(email: string) {
    this.users.add(email);
    return `user-${email}`;
  }
  signedOut: string[] = [];
  async signOutEverywhere(authUserId: string) {
    this.signedOut.push(authUserId);
  }

  /** authUserId -> confirmed factor id */
  verifiedFactors = new Map<string, string>();
  enrolled: string[] = [];
  totpCode = '123456';
  private userOf = (accessToken: string) => /^tok:(user-[^:]+):/.exec(accessToken)?.[1] ?? '';
  async getVerifiedTotpFactor(accessToken: string) {
    return this.verifiedFactors.get(this.userOf(accessToken)) ?? null;
  }
  /** extra confirmed authenticators per user (the first one is verifiedFactors) */
  extraFactors = new Map<string, { id: string; name: string }[]>();
  enrolledNames: (string | undefined)[] = [];
  async listAuthenticators(accessToken: string): Promise<AuthenticatorInfo[]> {
    const user = this.userOf(accessToken);
    const first = this.verifiedFactors.get(user);
    const all = [...(first ? [{ id: first, name: 'Phone app' }] : []), ...(this.extraFactors.get(user) ?? [])];
    return all.map((f, i) => ({ id: f.id, name: f.name, confirmed: true, createdAt: `2026-12-0${i + 1}`, lastUsedAt: null }));
  }
  removed: string[] = [];
  async removeAuthenticator(accessToken: string, factorId: string) {
    const user = this.userOf(accessToken);
    this.removed.push(factorId);
    if (this.verifiedFactors.get(user) === factorId) {
      const next = (this.extraFactors.get(user) ?? []).shift();
      if (next) this.verifiedFactors.set(user, next.id);
      else this.verifiedFactors.delete(user);
    } else {
      this.extraFactors.set(user, (this.extraFactors.get(user) ?? []).filter((f) => f.id !== factorId));
    }
    return true;
  }
  async verifyAnyTotp(accessToken: string, code: string) {
    const user = this.userOf(accessToken);
    const id = this.verifiedFactors.get(user);
    return id ? this.verifyTotp(accessToken, id, code) : null;
  }
  removedAll: string[] = [];
  async removeAllAuthenticators(authUserId: string) {
    this.removedAll.push(authUserId);
    this.verifiedFactors.delete(authUserId);
    this.extraFactors.delete(authUserId);
  }
  async enrollTotp(accessToken: string, name?: string): Promise<TotpEnrollment> {
    if (name === 'taken') throw new NameTakenError();
    this.enrolledNames.push(name);
    this.enrolled.push(this.userOf(accessToken));
    return { factorId: 'factor-1', qrCode: 'data:image/svg+xml;utf8,qr', secret: 'SECRET' };
  }
  async verifyTotp(accessToken: string, factorId: string, code: string): Promise<AuthTokens | null> {
    if (code !== this.totpCode) return null;
    const user = this.userOf(accessToken);
    if (this.verifiedFactors.has(user) && this.verifiedFactors.get(user) !== factorId) {
      this.extraFactors.set(user, [...(this.extraFactors.get(user) ?? []), { id: factorId, name: 'Added' }]);
    } else this.verifiedFactors.set(user, factorId);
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

export class FakeMailer implements Mailer {
  automations: AutomationEmail[] = [];
  async sendAutomation(mail: AutomationEmail) {
    if (this.failFor.has(mail.to)) throw new Error('resend down');
    this.automations.push(mail);
  }
  notices: NoticeEmail[] = [];
  async sendNotice(mail: NoticeEmail) {
    if (this.failFor.has(mail.to)) throw new Error('resend down');
    this.notices.push(mail);
  }
  recoveryNotices: { to: string }[] = [];
  async sendRecoveryNotice(mail: { to: string }) {
    this.recoveryNotices.push(mail);
  }
  sent: WelcomeEmail[] = [];
  failFor = new Set<string>();
  async sendWelcome(mail: WelcomeEmail) {
    if (this.failFor.has(mail.to)) throw new Error('resend down');
    this.sent.push(mail);
  }
  alerts: TeamAlertEmail[] = [];
  async sendTeamAlert(mail: TeamAlertEmail) {
    this.alerts.push(mail);
  }
  decisionAlerts: DecisionAlertEmail[] = [];
  async sendDecisionAlert(mail: DecisionAlertEmail) {
    if (this.failFor.has(mail.to)) throw new Error('resend down');
    this.decisionAlerts.push(mail);
  }
  leadAlerts: LeadAlertEmail[] = [];
  async sendLeadAlert(mail: LeadAlertEmail) {
    if (this.failFor.has(mail.to)) throw new Error('resend down');
    this.leadAlerts.push(mail);
  }
}

/** Fails loudly if a test reaches the database without asking for one. */
const noDb: Db = {
  rpc: async () => {
    throw new Error('no database in this test');
  },
};

/** Business details for tests (same shape as config/site.json). */
export const testSite = { brandName: 'Example Studio', ownerName: 'Robin Vale', ownerTitle: 'Founder', contactEmail: 'hello@studio.example' };

/** Worker variables for tests (same names as wrangler.jsonc "vars"). */
export const testEnv: Bindings = {
  ENVIRONMENT: 'local',
  SUPABASE_URL: 'https://example.invalid',
  SUPABASE_ANON_KEY: 'anon',
  SUPABASE_SERVICE_KEY: 'service',
  PORTAL_URL: 'https://portal.example.test',
  HUB_URL: 'https://hub.example.test',
  TURNSTILE_SIGNIN_SITE_KEY: '1x00000000000000000000AA',
  MAIL_FROM: 'Example Studio <noreply@mail.example.test>',
  R2_ACCOUNT_ID: 'acct',
  R2_FILES_BUCKET: 'bucket',
};

/** In-memory stand-in for Cloudflare's rate limiter: `limit` calls per key. */
export function fakeRateLimit(limit: number) {
  const counts = new Map<string, number>();
  return {
    keys: counts,
    async limit({ key }: { key: string }) {
      const n = (counts.get(key) ?? 0) + 1;
      counts.set(key, n);
      return { success: n <= limit };
    },
  };
}

export function setup(opts: { db?: Db; mailer?: Mailer | null; env?: Partial<Bindings> } = {}) {
  let current = new Date('2026-11-12T15:00:00Z');
  const clock = () => current;
  const directory = new FakeDirectory(clock);
  const auth = new FakeAuth();
  const mailer = opts.mailer === undefined ? new FakeMailer() : opts.mailer;
  const storage = new FakeStorage();
  const deps: Deps = { auth, directory, db: opts.db ?? noDb, mailer, verifyToken, now: clock, site: testSite, storage };
  const app = createApp(() => deps);
  const env: Bindings = { ...testEnv, ...opts.env };
  const call = (path: string, init: RequestInit = {}) =>
    app.request(path, init, env);
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    call(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
  const send = (method: string, path: string, body: unknown, headers: Record<string, string> = {}) =>
    call(path, {
      method,
      headers: { 'Content-Type': 'application/json', ...headers },
      body: method === 'GET' || body === undefined ? undefined : JSON.stringify(body),
    });
  return {
    deps,
    storage,
    now: clock,
    directory,
    auth,
    mailer,
    call,
    post,
    send,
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
};

/** Read every Set-Cookie header (Headers.getSetCookie is missing from the Workers typings). */
export const setCookies = (res: Response): string[] =>
  (res.headers as unknown as { getSetCookie(): string[] }).getSetCookie();
