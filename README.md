# trts-client-portal-service

API for the TRTS client portal. A Cloudflare Worker (Hono, TypeScript). The Vue app in
[trts-client-portal-web](https://github.com/t-schill-dev/trts-client-portal-web) talks only to this API.
The browser never talks to the database.

Plan: "Client Portal Plan (Combined, November 2026)", including the addendum "Architecture decision B".

## What exists (Phase 1 skeleton)

| Endpoint | What it does |
|---|---|
| `GET /api/health` | Liveness check |
| `POST /api/auth/request-code` | Email a 6-digit code to an invited, active person. Same neutral answer for everyone. Max 10 requests per person per day. |
| `POST /api/auth/verify-code` | Check the code, set httpOnly cookies, record the sign-in |
| `POST /api/auth/sign-out` | Clear cookies |
| `GET /api/admin/mfa` | Admin only. Has this admin set up an authenticator, and is the second step done? |
| `POST /api/admin/mfa/enroll` | Admin only. First-time setup: returns the QR code. Refused (409) once a device is confirmed. |
| `POST /api/admin/mfa/verify` | Admin only. Checks the 6-digit authenticator code and upgrades the session (aal2). |
| `GET /api/admin/ping` | Admin at aal2 only. Placeholder showing the gate every admin data route will use. |
| `GET /api/me` | Who am I (role comes from the database). Admins also get `needsSecondStep` until they pass the authenticator step. |

Every protected request checks: valid session, then the person is still **active** in the database
(removing a person takes effect on the next request). The cookie is httpOnly, SameSite=Strict, and
slides on a 30-minute idle window.

## Database

`supabase/migrations/` holds the tables in the `portal` schema: organizations (with `people_limit`),
people, admins, sign_in_log. A trigger enforces the people limit with row locking. `anon` and
`authenticated` have no access (migration 0002); only this API reads and writes through the service key.
Row-level security is on for every table (default deny). Per-feature policies come with each feature.

## Run it

```bash
npm install
npm run typecheck
npm test          # API tests plus the migrations, run on a real Postgres (PGlite)
cp .dev.vars.example .dev.vars   # fill in the UAT Supabase values
npm run dev
```

`SUPABASE_URL` and `SUPABASE_ANON_KEY` are public values and live in
`wrangler.jsonc`. The only secret is `SUPABASE_SERVICE_KEY`: it is never
committed and is set with `wrangler secret put` or in the Cloudflare dashboard.

## Not built yet (on purpose)

- Send Email hook so the 10-a-day cap also covers codes requested straight at Supabase (Proof-first item).
- Server-side idle timeout beyond the sliding cookie (Supabase Pro setting).
- Direct database connection through Hyperdrive (Phase 0 check). Until then the API reaches the
  `portal` schema through Supabase's REST interface with the service key.
- All feature endpoints (clients, steps, files, deliverables, ...).

## Branches

`feature/topic` → PR into `uat` → owner tests → `uat` → `main` only after approval.

## Scheduled jobs (GitHub Actions)

- `keep-awake.yml`: one small request a day so the Free Supabase project is not paused after 7 idle days.
- `nightly-backup.yml`: dumps the `portal` and `auth` schemas, encrypts the file and keeps it as a private artifact for 30 days. Needs two repository secrets: `SUPABASE_DB_URL` (the "Session pooler" connection string from Supabase, Connect) and `BACKUP_PASSPHRASE` (a long random phrase kept in a password manager; without it a backup cannot be opened). Restore by decrypting with `gpg` and running the file with `psql`.

## Known gaps (written down on purpose)

- **Idle timeout on the server.** The 30-minute sign-out is enforced by the sliding session cookie and by the web app. Supabase enforces an inactivity timeout on its own side only on the Pro plan. On Free, someone who copied the refresh token could keep a session alive beyond 30 minutes of inactivity. Decision pending: Pro at go-live (plan item D1).
- **Direct Supabase requests.** Someone with the public key can ask Supabase directly for a sign-in code for an invited address. Only invited addresses get one, and Supabase's own limits apply (20 emails an hour, one code per address a minute). The portal's stricter cap of 10 codes per person per day applies only to requests made through the portal. A Send Email hook would close this; parked until Phase 8.
- **Sign-in log.** The log records sign-ins made through the portal. Sign-ins made directly against Supabase are not logged; an access-token hook could add them but would also fire on every token refresh and could lock everyone out if it failed, so it is not built.
