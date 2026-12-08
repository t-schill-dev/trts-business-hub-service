# TRTS Hub (service)

> Name of the whole product: **TRTS Hub** (CRM and client portal). This repository, its Worker and its hostname keep the old name until the owner renames them; see `docs/phases/rename-and-second-project-steps.md` in the web repository.

API for the TRTS client portal. A Cloudflare Worker (Hono, TypeScript). The Vue app in
[trts-client-portal-web](https://github.com/t-schill-dev/trts-client-portal-web) talks only to this API.
The browser never talks to the database.

Plans and design live in the web repo, which is the source of truth for both repos:

- [Business hub plan](https://github.com/t-schill-dev/trts-client-portal-web/blob/uat/docs/business-hub-plan.md): the whole hub (CRM, client portal, email inbox, Books view of Ledgerline, Claude automations, lead sources), 25 November 2026.
- [Client portal plan](https://github.com/t-schill-dev/trts-client-portal-web/blob/uat/docs/client-portal-plan.md): portal build details, phases, checklist, including the addendum "Architecture decision B".
- [Architecture](https://github.com/t-schill-dev/trts-client-portal-web/blob/uat/docs/architecture.md) and [DESIGN.md](https://github.com/t-schill-dev/trts-client-portal-web/blob/uat/DESIGN.md).

The old Google Doc "Client Portal Plan (Combined, November 2026)" is no longer updated.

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

### Admin console (Phase 2)

Every route below needs a signed-in admin **and** the authenticator step (aal2). Clients get 403.
Routes marked 🔐 ask for the authenticator code again (`totpCode` in the body).

| Endpoint | What it does |
|---|---|
| `GET /api/admin/clients` | All clients: status, people and limit, last client sign-in, codes and sign-ins this month, open steps |
| `POST /api/admin/clients` | Add client wizard: organization, project, contacts, approver, links, steps. Saves a draft; `send: true` also sends the invitations |
| `GET /api/admin/clients/:id` | Client page: project and steps, people with sign-in counts (this and last month), notes, last 50 activity rows |
| `PATCH /api/admin/clients/:id` | Rename |
| `POST /api/admin/clients/:id/invitations` | Send the invitations not sent yet |
| `POST /api/admin/clients/:id/people` | Add a person (people limit enforced); `sendInvitation: true` to invite at once |
| `POST /api/admin/clients/:id/people-limit` 🔐 | Change the people limit (never below the active people) |
| `POST /api/admin/people/:id/invitation` | Send the welcome email again (once a minute at most) |
| `POST /api/admin/people/:id/remove` 🔐 | Remove access and end the person's sessions. The approver must be changed first |
| `POST /api/admin/projects/:id/approver` 🔐 | Change the named approver (same client, active people only) |
| `POST /api/admin/clients/:id/notes`, `PATCH`/`DELETE /api/admin/notes/:id` | Private notes (never shown to clients, never copied into logs) |
| `GET`/`PUT /api/admin/templates/default` | The default onboarding step list each new client starts from |

### Steps and onboarding (Phase 3)

Client routes (signed-in client people only; admins get 403). The person comes from the session check;
the database functions then check the step belongs to that person's own organization.

| Endpoint | What it does |
|---|---|
| `GET /api/me/overview` | Home: project and phase, "Your next step" (always one this person can do), the approver's step when they have none of their own, steps done of total, waiting on you / on the approver / on the owner (each with `type` and `linkSlot`), contact card (config/site.json) |
| `GET /api/me/steps` | Getting started: every client step in order with its state, request items, who confirmed and when |
| `POST /api/me/steps/:id/acknowledge` | "I've reviewed this" on an open acknowledge step: saves person and time |
| `POST /api/me/steps/:id/opened` | The client opened an external link: the step reads "Waiting on the owner" (first time only) |

Admin routes (admin at aal2):

| Endpoint | What it does |
|---|---|
| `PATCH /api/admin/steps/:id` | `status`: done, skipped or open (Mark done, Mark paid, Skip, Reopen); `link` (+ `signingProvider` for the agreement) |
| `GET /api/admin/clients/:id/signing-counter`, `GET /api/admin/signing-counter` (wizard) | Agreements sent this month (US Eastern, whole account) per signing tool, and the suggested tool (limits in src/policy.ts) |
| `PUT /api/admin/steps/:id/upload-items` | The documents an upload step asks for (rename keeps the id and Received status) |
| `POST /api/admin/upload-items/:id/received` | Mark one item Received (`received: false` to undo). All received finishes the step |
| `POST /api/admin/projects/:id/phase` | Onboarding to Project phase, only when no step is open |

Step states (`state` in every step): `not_started`, `waiting_on_owner`, `in_progress` (some documents
received), `locked` (waits for another step, for example the kickoff for the deposit), `done`, `skipped`.
Info steps count as done. Steps for the owner are never sent to clients.

Invitations: the API creates the person's sign-in account (people cannot sign themselves up), sends the
welcome email through Resend, and only then opens sign-in for that person. A person who was never
invited cannot get a code. Without the `RESEND_API_KEY` secret the wizard still saves a draft and says
email is not set up.

Every protected request checks: valid session, then the person is still **active** in the database
(removing a person takes effect on the next request). The cookie is httpOnly, SameSite=Strict, and
slides on a 30-minute idle window.

## Database

`supabase/migrations/` holds the tables in the `portal` schema: organizations (with `people_limit`),
people, admins, sign_in_log; from 0003 also projects (with the named approver), step templates, steps,
private notes and the append-only activity log. All admin reads and writes are Postgres functions
(`portal.admin_*`, one jsonb argument) that only the service role may run; tests run the same functions
on an in-memory Postgres. A trigger enforces the people limit with row locking. `anon` and
`authenticated` have no access (migration 0002); only this API reads and writes through the service key.
Row-level security is on for every table (default deny). Per-feature policies come with each feature.
Migration 0004 stops the public API roles running Supabase's `rls_auto_enable()` helper.
Migration 0005 (Phase 3) adds step completion by the owner, the signing tool and send date, link opened,
"can start after", the document request items table and the client and step functions (`portal.client_*`).

## Run it

```bash
npm install
npm run typecheck
npm test          # API tests plus the migrations, run on a real Postgres (PGlite)
cp .dev.vars.example .dev.vars   # then paste the service key (see Test mode below)
npm run dev
```

## API contract

`src/contract/index.ts` defines every request and response shape once, with zod.

- Each request body is parsed with its schema before anything reaches the database. A refused value
  answers `400 { error: 'invalid_input', field: 'contacts[0].email' }`; unknown fields are dropped.
- Each response is checked against its schema before it is sent. Fields the contract does not list are
  dropped, so a new database column never reaches the browser by accident. A mismatch is a bug: it
  answers `500 server_error` and logs the route and field name only.
- The file imports nothing but zod. The web app keeps a copy (`npm run sync-contract` there) and checks
  responses with it too. After changing a shape here, run that script in the web repo.

## Configuration

### Environments

| Name | What runs it | Settings | Deployed by |
| --- | --- | --- | --- |
| `local` | `npm run dev` on your computer | top-level `vars`, overridden by `.dev.vars` | you |
| `dev` | each pull request preview | `"previews"` block | Cloudflare, `npx wrangler preview` |
| `uat` | the `uat` branch | `"env": { "uat" }` | Cloudflare, `npx wrangler deploy --env uat` |
| `prod` | the `main` branch, from go-live | `"env": { "prod" }` | Cloudflare, `npx wrangler deploy --env prod` |

`GET /api/health` answers with the environment's name. Until Phase 8 all of them use the one Supabase
project and the portal address; then `uat` gets its own Supabase project, Worker name and address in its block.

### Cloudflare build settings (Settings, then Builds)

| Setting | uat (today) | prod (from go-live) |
| --- | --- | --- |
| Production branch | `uat` | `main` |
| Deploy command | `npx wrangler deploy --env uat` | `npx wrangler deploy --env prod` |
| Non-production branch deploy command | `npx wrangler preview` | `npx wrangler preview` |

A changed setting applies from the next build. `GET /api/health` shows which environment is live.

### Where each value lives

| Kind | Where | Examples |
| --- | --- | --- |
| Per environment (public) | `wrangler.jsonc`, one block per environment, read and checked by `src/config.ts` | `ENVIRONMENT`, `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `PORTAL_URL`, `MAIL_FROM` |
| Business details (same everywhere) | `config/site.json` | brand name, contact person, title and email (shown in emails; replies go there) |
| Secrets | `wrangler secret put --env uat` (or `--env prod`), previews: `npx wrangler preview base-config secret put`; never a file | `SUPABASE_SERVICE_KEY`, `RESEND_API_KEY` |
| Product rules (same everywhere) | `src/policy.ts` | daily code cap, idle sign-out, invitation wait |

- Cloudflare copies nothing between environment blocks, so each lists every variable.
  `test/config.test.ts` fails if a block is missing one, or names the wrong environment.
- A missing or malformed value makes `src/config.ts` refuse the request and log the setting's name.
- GitHub Actions read the same file: `node scripts/wrangler-var.mjs NAME uat`. Only real secrets (backup)
  are GitHub secrets.
- Email wording lives in `src/emails/*.copy.ts` as text blocks with `{placeholders}`; the shared look
  (layout and brand colours) is `src/emails/layout.ts`.
- `test/config.test.ts` also checks that no address or business name creeps back into `src/`.

## Not built yet (on purpose)

- Send Email hook so the 10-a-day cap also covers codes requested straight at Supabase (Proof-first item).
- Server-side idle timeout beyond the sliding cookie (Supabase Pro setting).
- Direct database connection through Hyperdrive (Phase 0 check). Until then the API reaches the
  `portal` schema through Supabase's REST interface with the service key.
- Client-side steps, files, deliverables and the rest (Phases 3 to 7).

## Client lifecycle: add, remove, restore, archive

Who does what: the owner uses the admin console (Add client, Remove access, Restore access, Archive). Every change is logged. Sensitive steps (remove, restore) ask for the authenticator code again. Archive and un-archive do not.

**Where this lives in the code.** All of these are routes in `src/routes/adminConsole.ts`: `POST /clients/:id/archive` (archive and restore, body `archived: true|false`, database function `admin_set_client_archived`), `POST /people/:id/remove` (Remove access), `POST /people/:id/reactivate` (Restore access, database function `admin_reactivate_person`), `GET /clients/:id/delete-summary` and `POST /clients/:id/delete` (delete). In the web repo the buttons are on `src/views/admin/ClientView.vue`, and delete is `src/components/DeleteClientPanel.vue`.

**Add a client**
1. Admin view, Add client. Enter the client name and each contact's email. Each email must not be on any existing record, including removed ones.
2. Choose the signing tool, then Save draft, or Send invitations to send the welcome email.
3. The client signs in with a 6-digit code sent to their email. A code is only sent when their record is active and linked to a sign-in account.

**Stop access for one person (keep the record)**
1. Client page, Remove access, then the authenticator code.
2. Access ends on their next request. Their sessions are signed out. Nothing is deleted.

**Undo that (same person, same email)**
1. Client page, Restore access, then the authenticator code.
2. Refused if the client is closed, the person is already active, or the people limit is full.
3. Do not add a second record with the same email. Restore the existing one.

**Hide a client from the list**
1. Client list, Archive. Archived clients are hidden until you tick "Show archived clients".
2. Archive does not change sign-in. Use Remove access on each person to stop their access too.
3. Restore brings the client back into the list.

**A client asks to be deleted**
1. Remove access on each person first, so access stops at once. Then Archive the client.
2. Permanent delete is not built. The sign-in and activity logs are append-only and reference people, so a delete is blocked by design. Erasing data needs a decision first (see the plan, section 12.9).

**Never**
- Do not delete sign-in accounts in the Supabase Users list, and do not delete rows by hand in the Supabase tables. Deleting a sign-in account while its client record still points to it stops codes for that client with "Signups not allowed for otp", and no email is sent.

**If a client gets no code**
1. Check the client is active on the client page, and not archived.
2. Check the sign-in account exists in Supabase Authentication, Users, for that exact email.
3. If the account is missing, create it in Supabase (Add user, with the email, auto-confirmed). Then ask for the record to be relinked to the new account ID. Do not reuse an old ID.
4. Check the Resend Emails list for the address to confirm the code was sent.

## Migration status and manual export (scripts)

Both Supabase projects run on the Free plan, so the owner checks and backs up by hand. Neither script writes to a database.

- `node scripts/migration-status.mjs --dry-run` lists the migration files and the newest number (no database is read).
- `node scripts/migration-status.mjs --applied applied.txt` compares the files with what one project reports as applied
  (`select version from supabase_migrations.schema_migrations order by version;`, saved one per line). It prints LEVEL, BEHIND or UNKNOWN and exits 1 unless level. Run it once per project; both must say the same newest number.
- `scripts/manual-export.sh uat|prod` dumps the `portal` and `auth` schemas with `pg_dump` into an encrypted file (needs `SUPABASE_DB_URL` and `BACKUP_PASSPHRASE` in your shell, never in git).

## Documenso webhook (signature counts)

Documenso sends each event to `POST /api/webhooks/documenso`. The route is public but checks the
`X-Documenso-Secret` header against the `DOCUMENSO_WEBHOOK_SECRET` Worker secret (constant-time compare).
Without that secret every call is refused with 503. Only `DOCUMENT_COMPLETED` and `RECIPIENT_SIGNED` are
kept, in `portal.documenso_events` (type, document id, recipient id, time; no names or emails). A redelivered
event is stored once (dedupe on the SHA-256 of the body).

Setup, per environment:
1. `npx wrangler secret put DOCUMENSO_WEBHOOK_SECRET --env uat` (pick a long random value).
2. In Documenso, Settings, Webhooks, add a webhook to `https://<worker-address>/api/webhooks/documenso`,
   set the same value as the secret, and tick `Document completed` and `Recipient signed`.
3. The count for the admin console: `GET /api/admin/documenso/counts` (admin, aal2): `thisMonth`,
   `lastMonth`, `allTime`, `recipientsSignedThisMonth` (US Eastern months).

## Cal.com webhook (booked calls)

Cal.com sends each booking event to `POST /api/webhooks/calcom`. The route is public but verifies the
`x-cal-signature-256` header (HMAC SHA-256 of the raw body, hex) against the `CALCOM_WEBHOOK_SECRET` Worker
secret, in constant time, before reading anything. Without that secret every call is refused with 503. Only
`BOOKING_CREATED`, `BOOKING_RESCHEDULED` and `BOOKING_CANCELLED` are used; other events are acknowledged and dropped.

A booking finds the contact by email, or creates a lead (source from the hidden `source` field: a tracked
link's name when it matches a link, else `Cal.com (<value>)`). It adds the call to the timeline, moves an
New or Contacted deal to Call booked, and appears on Today. A reschedule cancels the old booking. A
redelivered event changes nothing.

Setup, per environment:
1. `npx wrangler secret put CALCOM_WEBHOOK_SECRET --env uat` (pick a long random value).
2. In Cal.com, Settings, Developer, Webhooks, add `https://<worker-address>/api/webhooks/calcom`, set the same
   value as the secret, and tick Booking created, Booking rescheduled and Booking cancelled.

## Website messages (public lead intake)

`POST /api/public/leads` takes the business website's contact form and price
estimator, and the portfolio (saigeschill.com) contact form (source `portfolio_form`). It checks, in order: the website origin (`LEAD_ALLOWED_ORIGINS`), a
rate limit of 5 per minute per visitor address (`LEAD_RATE_LIMIT`, in
wrangler.jsonc), the hidden spam trap (`website`) and the Cloudflare Turnstile
token (`TURNSTILE_SECRET`). A new email becomes a lead with a deal in "To
contact"; a known email gets a note on its record. A known tracked link name
(`ref`) becomes the lead's source, as with Cal.com bookings. The active owner
account gets a short email (who and from where, never the message).

Setup (owner, in Cloudflare; never paste the values in chat):

1. Cloudflare dashboard > Turnstile: add a widget for the business site's
   hostnames (live domain plus the uat preview host). The site key goes in the
   website's `js/config.js`; the secret key goes here.
2. `npx wrangler secret put TURNSTILE_SECRET --env uat`
3. `npx wrangler secret put LEAD_ALLOWED_ORIGINS --env uat`, for example
   `https://traumaresponsive-trainingsolutions.com,https://<uat preview host>`
   (no paths, no trailing slash).

## Team messages and the unread alert
Staff only (`/api/admin/team/*`): one team chat plus comments on a contact. The owner and the assistant both read and write. The open screen checks for new messages every 15 seconds.

A scheduled run (Cloudflare cron, every 5 minutes, set in `wrangler.jsonc` for uat and prod) emails each staff member once for messages left unread for 10 minutes or more. The email never shows what a message says. It needs `RESEND_API_KEY`; without it no alert is sent and nothing is marked as alerted. Wording: `src/emails/teamAlert.copy.ts`.

## Test mode (UI testing on your own computer)

Lets you click through the screens without the emailed code or the
authenticator. It only works on your own computer: the API must run with
`ENVIRONMENT=local` and `TEST_MODE=on` (both in `.dev.vars`), and the request
must come to `localhost` or `127.0.0.1`. A deployed Worker (dev previews, uat,
prod) can never switch it on. Code: `src/lib/testMode.ts`.

### One-time setup

1. Install Node 22 or newer and git.
2. Clone this repo and trts-client-portal-web into the same folder. In each,
   run `git checkout uat` and `npm ci`.
3. In this repo's top folder (next to `package.json`), run
   `cp .dev.vars.example .dev.vars`. Files starting with a dot are hidden in
   Finder (Cmd+Shift+. shows them).
4. In Supabase, open the project, then Project Settings, API Keys, Secret keys,
   and create a new secret key named `local-dev`. Paste it after
   `SUPABASE_SERVICE_KEY=` in `.dev.vars`. Do not roll or delete the existing
   secret key: the deployed portal uses it.

### Each time you test

1. Here: `npm run dev` (API on http://localhost:8787).
2. In trts-client-portal-web, in a second Terminal window: `npm run dev`.
3. Open http://localhost:5173. The page says "Local environment".
4. Scroll past the normal Sign in box to the **Test mode** box. Type the email
   of an active admin or client and click "Sign in for testing". No code is sent.
   Every page then shows a TEST MODE banner.

### Good to know

- Until Phase 8 the local API uses the one portal database, so changes you
  make are real.
- The person must still be active in the database; a test session ends after 8 hours.
- Removing a person, changing the approver and changing the people limit ask
  for the authenticator code again, so they do not work in test mode.
- No Test mode box? Check `TEST_MODE=on` and `ENVIRONMENT=local` in
  `.dev.vars`, stop the API with Ctrl+C, run `npm run dev` again and reload.
- **Turn off:** remove the `TEST_MODE` line (or set it to `off`) and restart.

## Branches

`feature/topic` → PR into `uat` → owner tests → `uat` → `main` only after approval.

## Scheduled jobs

- Keep awake (Cloudflare, no secrets): the Worker's 5-minute schedule sends one small request a day (09:00 UTC, `src/lib/keepAwake.ts`) so the Free Supabase project is not paused after 7 idle days. It replaced the GitHub Actions `keep-awake.yml` on 2026-12-07. If Supabase pauses anyway, open the Worker's logs in Cloudflare and look for "Keep-awake".
- GitHub Actions `nightly-backup.yml`: dumps the `portal` and `auth` schemas, encrypts the file and keeps it as a private artifact for 30 days. Needs two repository secrets: `SUPABASE_DB_URL` (the "Session pooler" connection string from Supabase, Connect) and `BACKUP_PASSPHRASE` (a long random phrase kept in a password manager; without it a backup cannot be opened). Restore by decrypting with `gpg` and running the file with `psql`.

## Security settings

- **Sign-in rate limit.** Asking for a code and checking a code are limited to 10 requests a minute per visitor address (Cloudflare rate limiter `AUTH_RATE_LIMIT` in every `wrangler.jsonc` block, number in `src/policy.ts`). Over the limit the API answers 429 `too_many_requests`.
- **Headers.** Every API answer sends HSTS, `nosniff`, `no-referrer`, `no-store` and `noindex` (`src/middleware.ts`).
- **Dependencies.** CI fails on a high or critical `npm audit` finding in shipped packages; Dependabot opens weekly update PRs to uat.

## Known gaps (written down on purpose)

- **Idle timeout on the server.** The 30-minute sign-out is enforced by the sliding session cookie and by the web app. Supabase enforces an inactivity timeout on its own side only on the Pro plan. On Free, someone who copied the refresh token could keep a session alive beyond 30 minutes of inactivity. Decision pending: Pro at go-live (plan item D1).
- **Direct Supabase requests.** Someone with the public key can ask Supabase directly for a sign-in code for an invited address. Only invited addresses get one, and Supabase's own limits apply (20 emails an hour, one code per address a minute). The portal's stricter cap of 10 codes per person per day applies only to requests made through the portal. A Send Email hook would close this; parked until Phase 8.
- **Sign-in log.** The log records sign-ins made through the portal. Sign-ins made directly against Supabase are not logged; an access-token hook could add them but would also fire on every token refresh and could lock everyone out if it failed, so it is not built.
