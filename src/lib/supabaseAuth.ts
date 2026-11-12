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
  /** Ask Supabase to email a 6-digit code. Never creates a new user. */
  sendCode(email: string): Promise<void>;
  verifyCode(email: string, code: string): Promise<AuthTokens | null>;
  refresh(refreshToken: string): Promise<AuthTokens | null>;
  /** Admin call: end every session of this user (used when access is removed). */
  signOutEverywhere(authUserId: string): Promise<void>;
}

export class SupabaseAuthClient implements AuthClient {
  constructor(
    private readonly url: string,
    private readonly anonKey: string,
    private readonly serviceKey: string,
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

  async signOutEverywhere(authUserId: string) {
    const res = await fetch(`${this.url}/auth/v1/admin/users/${encodeURIComponent(authUserId)}/logout`, {
      method: 'POST',
      headers: this.headers(this.serviceKey),
    });
    if (!res.ok && res.status !== 404) throw new Error(`sign out failed: ${res.status}`);
  }
}
