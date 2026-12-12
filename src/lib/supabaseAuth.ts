// Thin client for Supabase Auth (email code sign-in). The code itself is made,
// emailed (through Resend SMTP configured in Supabase) and checked by Supabase.
// We never write our own code system.

export interface AuthTokens {
  accessToken: string;
  refreshToken: string;
  authUserId: string;
  email: string;
  expiresIn: number;
}

export interface AuthClient {
  /** Ask Supabase to email a sign-in code (6 to 8 digits, set in the Supabase dashboard). Never creates a new user. */
  sendCode(email: string): Promise<void>;
  verifyCode(email: string, code: string): Promise<AuthTokens | null>;
  refresh(refreshToken: string): Promise<AuthTokens | null>;
  /**
   * Admin call: make sure a sign-in account exists for this invited email
   * (people cannot sign themselves up). Fine if it already exists. Returns the
   * account's id so the client record can be pointed at it.
   */
  ensureUser(email: string): Promise<string>;
  /** Admin call: end every session of this user (used when access is removed). */
  signOutEverywhere(authUserId: string): Promise<void>;
  /** The user's confirmed authenticator factor, if they have set one up. */
  getVerifiedTotpFactor(accessToken: string): Promise<string | null>;
  /** Start authenticator setup. Clears earlier unfinished setups first. The name is shown in the Security tab. */
  enrollTotp(accessToken: string, name?: string): Promise<TotpEnrollment>;
  /** Every authenticator the user has, confirmed ones first. */
  listAuthenticators(accessToken: string): Promise<AuthenticatorInfo[]>;
  /** Remove one authenticator. Supabase asks for an aal2 session when a confirmed one exists. */
  removeAuthenticator(accessToken: string, factorId: string): Promise<boolean>;
  /** Admin call: remove every authenticator of this user (used when a recovery code is accepted). */
  removeAllAuthenticators(authUserId: string): Promise<void>;
  /** Check a code against each confirmed authenticator; the one that matches wins. */
  verifyAnyTotp(accessToken: string, code: string): Promise<AuthTokens | null>;
  /** Check an authenticator code. A correct code returns a new (aal2) session. */
  verifyTotp(accessToken: string, factorId: string, code: string): Promise<AuthTokens | null>;
}

export interface AuthenticatorInfo {
  id: string;
  name: string;
  confirmed: boolean;
  createdAt: string;
  /** Supabase's last change to the factor; changes each time it is used to sign in. */
  lastUsedAt: string | null;
}

export interface TotpEnrollment {
  factorId: string;
  /** SVG image as a data: URL, ready for an <img>. */
  qrCode: string;
  /** Same secret as text, for typing into an authenticator app by hand. */
  secret: string;
}

/** Supabase refused because the user already has an authenticator with this name. */
export class NameTakenError extends Error {
  constructor() {
    super('authenticator name taken');
  }
}

export class SupabaseAuthClient implements AuthClient {
  constructor(
    private readonly url: string,
    private readonly anonKey: string,
    private readonly serviceKey: string,
    /** Label the authenticator app shows next to the code (the business name). */
    private readonly totpIssuer: string,
  ) {}

  private headers(key: string) {
    return { apikey: key, Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' };
  }

  async sendCode(email: string) {
    const res = await fetch(`${this.url}/auth/v1/otp`, {
      method: 'POST',
      headers: this.headers(this.anonKey),
      body: JSON.stringify({ email, create_user: false }),
    });
    if (!res.ok) throw new Error(`send code failed: ${res.status}`);
  }

  private async tokens(res: Response): Promise<AuthTokens | null> {
    if (!res.ok) return null;
    const j = (await res.json()) as {
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
      user?: { id?: string; email?: string };
    };
    if (!j.access_token || !j.refresh_token || !j.user?.id) return null;
    return {
      accessToken: j.access_token,
      refreshToken: j.refresh_token,
      authUserId: j.user.id,
      email: (j.user.email ?? '').toLowerCase(),
      expiresIn: j.expires_in ?? 3600,
    };
  }

  async verifyCode(email: string, code: string) {
    const res = await fetch(`${this.url}/auth/v1/verify`, {
      method: 'POST',
      headers: this.headers(this.anonKey),
      body: JSON.stringify({ type: 'email', email, token: code }),
    });
    return this.tokens(res);
  }

  async refresh(refreshToken: string) {
    const res = await fetch(`${this.url}/auth/v1/token?grant_type=refresh_token`, {
      method: 'POST',
      headers: this.headers(this.anonKey),
      body: JSON.stringify({ refresh_token: refreshToken }),
    });
    return this.tokens(res);
  }

  async ensureUser(email: string) {
    const res = await fetch(`${this.url}/auth/v1/admin/users`, {
      method: 'POST',
      headers: this.headers(this.serviceKey),
      body: JSON.stringify({ email, email_confirm: true }),
    });
    if (res.ok) {
      const body = (await res.json()) as { id?: string };
      if (body.id) return body.id;
      throw new Error('create user failed: no id');
    }
    if (res.status === 422) {
      const text = await res.text();
      if (/exist|registered/i.test(text)) {
        const id = await this.findUserId(email);
        if (id) return id;
      }
    }
    throw new Error(`create user failed: ${res.status}`);
  }

  /** Look an existing account up by email (pages through the admin user list). */
  private async findUserId(email: string): Promise<string | null> {
    const wanted = email.toLowerCase();
    for (let page = 1; page <= 50; page++) {
      const res = await fetch(`${this.url}/auth/v1/admin/users?page=${page}&per_page=200`, {
        headers: this.headers(this.serviceKey),
      });
      if (!res.ok) return null;
      const body = (await res.json()) as { users?: { id: string; email?: string | null }[] };
      const users = body.users ?? [];
      const hit = users.find((u) => (u.email ?? '').toLowerCase() === wanted);
      if (hit) return hit.id;
      if (users.length < 200) return null;
    }
    return null;
  }

  async signOutEverywhere(authUserId: string) {
    const res = await fetch(`${this.url}/auth/v1/admin/users/${encodeURIComponent(authUserId)}/logout`, {
      method: 'POST',
      headers: this.headers(this.serviceKey),
    });
    if (!res.ok && res.status !== 404) throw new Error(`sign out failed: ${res.status}`);
  }

  private userHeaders(accessToken: string) {
    return { apikey: this.anonKey, Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' };
  }

  private async factors(accessToken: string) {
    const res = await fetch(`${this.url}/auth/v1/user`, { headers: this.userHeaders(accessToken) });
    if (!res.ok) throw new Error(`read factors failed: ${res.status}`);
    const j = (await res.json()) as {
      factors?: { id: string; friendly_name?: string; factor_type: string; status: string; created_at?: string; updated_at?: string }[];
    };
    return (j.factors ?? []).filter((f) => f.factor_type === 'totp');
  }

  async getVerifiedTotpFactor(accessToken: string) {
    const list = await this.factors(accessToken);
    return list.find((f) => f.status === 'verified')?.id ?? null;
  }

  async listAuthenticators(accessToken: string): Promise<AuthenticatorInfo[]> {
    const list = (await this.factors(accessToken)).filter((f) => f.status === 'verified');
    return list
      .map((f) => ({
        id: f.id,
        name: f.friendly_name ?? 'Authenticator',
        confirmed: true,
        createdAt: f.created_at ?? '',
        lastUsedAt: f.updated_at && f.updated_at !== f.created_at ? f.updated_at : null,
      }))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  async removeAuthenticator(accessToken: string, factorId: string) {
    const res = await fetch(`${this.url}/auth/v1/factors/${encodeURIComponent(factorId)}`, {
      method: 'DELETE',
      headers: this.userHeaders(accessToken),
    });
    return res.ok;
  }

  async removeAllAuthenticators(authUserId: string) {
    const id = encodeURIComponent(authUserId);
    const res = await fetch(`${this.url}/auth/v1/admin/users/${id}/factors`, { headers: this.headers(this.serviceKey) });
    if (!res.ok) throw new Error(`list factors failed: ${res.status}`);
    const list = (await res.json()) as { id: string }[];
    for (const f of list) {
      const del = await fetch(`${this.url}/auth/v1/admin/users/${id}/factors/${encodeURIComponent(f.id)}`, {
        method: 'DELETE',
        headers: this.headers(this.serviceKey),
      });
      if (!del.ok) throw new Error(`remove factor failed: ${del.status}`);
    }
  }

  async verifyAnyTotp(accessToken: string, code: string) {
    for (const f of (await this.factors(accessToken)).filter((x) => x.status === 'verified')) {
      const tokens = await this.verifyTotp(accessToken, f.id, code);
      if (tokens) return tokens;
    }
    return null;
  }

  async enrollTotp(accessToken: string, name?: string): Promise<TotpEnrollment> {
    for (const f of (await this.factors(accessToken)).filter((x) => x.status !== 'verified')) {
      await fetch(`${this.url}/auth/v1/factors/${encodeURIComponent(f.id)}`, {
        method: 'DELETE',
        headers: this.userHeaders(accessToken),
      });
    }
    const res = await fetch(`${this.url}/auth/v1/factors`, {
      method: 'POST',
      headers: this.userHeaders(accessToken),
      body: JSON.stringify({
        factor_type: 'totp',
        friendly_name: name ?? `admin-${Date.now()}`,
        issuer: this.totpIssuer,
      }),
    });
    if (res.status === 422) throw new NameTakenError();
    if (!res.ok) throw new Error(`enroll failed: ${res.status}`);
    const j = (await res.json()) as { id: string; totp: { qr_code: string; secret: string } };
    const qr = j.totp.qr_code;
    return {
      factorId: j.id,
      qrCode: qr.startsWith('data:') ? qr : `data:image/svg+xml;utf8,${encodeURIComponent(qr)}`,
      secret: j.totp.secret,
    };
  }

  async verifyTotp(accessToken: string, factorId: string, code: string) {
    const id = encodeURIComponent(factorId);
    const challenge = await fetch(`${this.url}/auth/v1/factors/${id}/challenge`, {
      method: 'POST',
      headers: this.userHeaders(accessToken),
      body: '{}',
    });
    if (!challenge.ok) return null;
    const { id: challengeId } = (await challenge.json()) as { id: string };
    const res = await fetch(`${this.url}/auth/v1/factors/${id}/verify`, {
      method: 'POST',
      headers: this.userHeaders(accessToken),
      body: JSON.stringify({ challenge_id: challengeId, code }),
    });
    return this.tokens(res);
  }
}
