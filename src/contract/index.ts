// The API contract: the shape of every admin console and client request and response,
// defined once with zod.
//
// - The API parses each request body with these schemas before anything
//   reaches the database, and checks each response before it is sent, so the
//   browser never gets a field that is not listed here.
// - The web app uses a copy of this file (npm run sync-contract in
//   trts-hub-web) for its types and checks responses with it too.
//
// Rules for this file: import nothing but zod, so it can be copied as is.
// Change a shape here, then run the web app's sync script.

import { z } from 'zod';

// ------------------------------------------------------------------ limits

/** Upper bounds on one Add client request (plan B5). */
export const MAX_CONTACTS = 20;
export const MAX_STEPS = 40;
export const PEOPLE_LIMIT_MIN = 1;
export const PEOPLE_LIMIT_MAX = 50;
export const DEFAULT_PEOPLE_LIMIT = 3;

// ------------------------------------------------------------ basic values

export const EMAIL_PATTERN = /^[^\s@]{1,64}@[^\s@]{1,255}$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const STEP_TYPES = ['upload_request', 'external_link', 'acknowledge', 'approval', 'info'] as const;
export const FOR_WHOM = ['client_team', 'approver', 'owner'] as const;
export const LINK_SLOTS = ['agreement', 'deposit_invoice', 'kickoff'] as const;
/** Signing tools for the Services Agreement (addendum "Backup signing provider"). */
export const SIGNING_PROVIDERS = ['pandadoc', 'documenso'] as const;
/**
 * Where a step stands. The screens turn these into words: Not started,
 * Waiting on the owner, In progress, Can start after ..., Done, Skipped.
 */
export const STEP_STATES = ['not_started', 'waiting_on_owner', 'in_progress', 'locked', 'done', 'skipped'] as const;
/** Upper bound on the documents one upload step asks for. */
export const MAX_UPLOAD_ITEMS = 30;

export const id = z.string().regex(UUID_PATTERN).transform((s) => s.toLowerCase());

/** Trimmed text, at most `max` characters, never empty. */
const requiredText = (max: number) => z.string().trim().min(1).max(max);
/** Trimmed text, at most `max` characters; missing or null becomes ''. */
const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .nullish()
    .transform((s) => s ?? '');

export const email = z
  .string()
  .trim()
  .toLowerCase()
  .max(320)
  .regex(EMAIL_PATTERN);

/** Only https links (PandaDoc, invoice, Cal.com), no user:password part. Empty means "no link yet". */
export const httpsLink = optionalText(2000).transform((s, ctx) => {
  if (!s) return null;
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    ctx.addIssue({ code: 'custom', message: 'not a link' });
    return z.NEVER;
  }
  if (u.protocol !== 'https:' || u.username || u.password) {
    ctx.addIssue({ code: 'custom', message: 'must be https' });
    return z.NEVER;
  }
  return u.toString();
});

export const totpCode = z.string().trim().regex(/^\d{6}$/);

const peopleLimit = z.number().int().min(PEOPLE_LIMIT_MIN).max(PEOPLE_LIMIT_MAX);

// ------------------------------------------------------------------ health

/** GET /api/health: the Worker is up, and which environment it is. */
export const healthResponse = z.object({
  ok: z.literal(true),
  environment: z.enum(['local', 'dev', 'uat', 'prod']).nullable(),
  /** Test mode is on (your own computer only, see the API's src/lib/testMode.ts). */
  testMode: z.boolean().optional(),
  /** Public Turnstile site key for the sign-in screen; absent when the check is off (local). */
  turnstileSiteKey: z.string().nullable().optional(),
});

// ---------------------------------------------------------------- sign-in
// These keep their own error codes (invalid_email, invalid_code) so a refused
// sign-in never says which part was wrong.

/** POST /auth/request-code */
export const requestCodeRequest = z.object({ email, turnstileToken: z.string().max(2048).optional() });
/** POST /auth/verify-code */
/** The emailed sign-in code. Supabase's code length is a dashboard setting (6 on UAT, 8 on production), so 6 to 8 digits are accepted. The authenticator code (`totpCode`) stays 6 digits. */
export const emailCode = z.string().trim().regex(/^\d{6,8}$/);
export const verifyCodeRequest = z.object({ email, code: emailCode });
/** POST /auth/test-sign-in (test mode only, on your own computer). */
export const testSignInRequest = z.object({ email });
export const testSignInResponse = z.object({ role: z.enum(['admin', 'client']) });
/** POST /admin/mfa/verify. factorId only while setting up the authenticator. */
export const verifyAuthenticatorRequest = z.object({ code: totpCode, factorId: z.string().max(100).optional() });

/** GET /admin/mfa */
export const authenticatorStatusResponse = z.object({ enrolled: z.boolean(), secondStepDone: z.boolean(), /** The authenticator was confirmed in this session (not only remembered on this browser for 24 hours). */ fresh: z.boolean() });
/** POST /admin/mfa/enroll. qrCode is a data: URL image. */
export const authenticatorEnrollResponse = z.object({
  factorId: z.string(),
  qrCode: z.string().startsWith('data:'),
  secret: z.string(),
});

/** GET /admin/security/authenticators */
export const authenticatorListResponse = z.object({
  authenticators: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      confirmed: z.boolean(),
      createdAt: z.string(),
      lastUsedAt: z.string().nullable(),
    }),
  ),
});
/** POST /admin/security/authenticators: the name shown in the list. */
export const addAuthenticatorRequest = z.object({ name: z.string().trim().min(1).max(40) });
/** POST /admin/security/authenticators/confirm */
export const confirmAuthenticatorRequest = z.object({ factorId: z.string().min(1).max(100), code: totpCode });

/** GET /admin/security/recovery-codes */
export const recoveryStatusResponse = z.object({ remaining: z.number().int(), createdAt: z.string().nullable() });
/** POST /admin/security/recovery-codes: the new set, shown once. */
export const recoveryCodesResponse = z.object({ codes: z.array(z.string()) });
/** POST /admin/recovery/use: one recovery code, after the emailed code. */
export const useRecoveryCodeRequest = z.object({ code: z.string().trim().min(8).max(20) });

/** GET /me */
export const meResponse = z.discriminatedUnion('role', [
  z.object({
    role: z.literal('admin'),
    email: z.string(),
    needsSecondStep: z.boolean(),
    /** Owner can change records; assistant sees everything and changes nothing (CRM plan 3.4). */
    staffRole: z.enum(['owner', 'assistant']).optional(),
    /** Signed in through test mode: the page shows a TEST MODE banner. */
    testMode: z.boolean().optional(),
  }),
  z.object({
    role: z.literal('client'),
    email: z.string(),
    displayName: z.string(),
    isApprover: z.boolean(),
    testMode: z.boolean().optional(),
  }),
]);
export type Me = z.output<typeof meResponse>;

// ---------------------------------------------------------------- requests

export const stepItem = z.object({
  type: z.enum(STEP_TYPES),
  forWhom: z.enum(FOR_WHOM).default('client_team'),
  title: requiredText(200),
  body: optionalText(4000),
  link: httpsLink,
  linkSlot: z.enum(LINK_SLOTS).nullish().transform((s) => s ?? null),
  /** Days before the due date to remind; null = Off; left out = 2 (the portal default). */
  reminderDaysBefore: z.number().int().min(1).max(14).nullable().optional(),
  /** Template only: the Add client wizard leaves this step out unless the owner ticks it. */
  startsOff: z.boolean().optional(),
});

export const stepList = z.array(stepItem).min(1).max(MAX_STEPS);

export const contact = z.object({
  displayName: requiredText(120),
  email,
});

/** POST /admin/clients (Add client wizard). */
export const createClientRequest = z
  .object({
    organization: z.object({
      name: requiredText(200),
      peopleLimit: peopleLimit.default(DEFAULT_PEOPLE_LIMIT),
    }),
    project: z.object({ name: requiredText(200) }),
    contacts: z
      .array(contact)
      .min(1)
      .max(MAX_CONTACTS)
      .refine((cs) => new Set(cs.map((c) => c.email)).size === cs.length, 'emails must differ'),
    approverIndex: z.number().int().min(0),
    links: z
      .object(Object.fromEntries(LINK_SLOTS.map((s) => [s, httpsLink])) as Record<
        (typeof LINK_SLOTS)[number],
        typeof httpsLink
      >)
      .partial()
      .default({}),
    steps: stepList,
    /** Signing tool of the agreement link (counted per month). */
    signingProvider: z.enum(SIGNING_PROVIDERS).default('pandadoc'),
    send: z.boolean().default(false),
  })
  .superRefine((b, ctx) => {
    if (b.approverIndex >= b.contacts.length) {
      ctx.addIssue({ code: 'custom', path: ['approverIndex'], message: 'no such contact' });
    }
  });

/** GET /admin/clients/:id/delete-summary: what a delete would remove, for the warning screen. */
export const deleteSummaryResponse = z.object({
  name: z.string(),
  lifecycle: z.string(),
  people: z.number(),
  projects: z.number(),
  openProjects: z.number(),
  files: z.number(),
  deals: z.number(),
  contacts: z.number(),
});
/** POST /admin/clients/:id/delete: permanent. Needs the client's name typed again and the authenticator code. */
export const deleteClientRequest = z.object({ name: requiredText(200), totpCode });

/** POST /admin/clients/:id/start-project: a new project for a client that has none open. */
export const startProjectRequest = z.object({
  project: z.object({ name: requiredText(200) }),
  approverPersonId: id,
  links: z
    .object(Object.fromEntries(LINK_SLOTS.map((s) => [s, httpsLink])) as Record<
      (typeof LINK_SLOTS)[number],
      typeof httpsLink
    >)
    .partial()
    .default({}),
  steps: stepList,
  signingProvider: z.enum(SIGNING_PROVIDERS).default('pandadoc'),
});
export const startProjectResponse = z.object({ projectId: id });

/** PATCH /admin/clients/:id */
export const renameClientRequest = z.object({ name: requiredText(200) });

/** POST /admin/clients/:id/people */
export const addPersonRequest = contact.extend({ sendInvitation: z.boolean().default(false) });

/** POST /admin/clients/:id/people-limit (asks for the authenticator code again). */
export const setPeopleLimitRequest = z.object({ peopleLimit, totpCode });

/** POST /admin/people/:id/remove (asks for the authenticator code again). */
export const removePersonRequest = z.object({ totpCode });

/** POST /admin/people/:id/reactivate (asks for the authenticator code again). */
export const reactivatePersonRequest = z.object({ totpCode });

/** POST /admin/clients/:id/archive: archive or restore a client (no authenticator code: reversible). */
export const archiveClientRequest = z.object({ archived: z.boolean() });

/** POST /admin/projects/:id/approver (asks for the authenticator code again). */
export const setApproverRequest = z.object({ personId: id, totpCode });

/** POST /admin/clients/:id/notes and PATCH /admin/notes/:id */
export const noteRequest = z.object({ body: requiredText(10000) });

/** PUT /admin/templates/default */
export const saveDefaultStepsRequest = z.object({ items: stepList });

/**
 * PATCH /admin/steps/:id: change the status (Mark done, Skip, Reopen), the
 * link, or both. signingProvider goes with the agreement link only.
 */
export const updateStepRequest = z
  .object({
    status: z.enum(['done', 'skipped', 'open']).optional(),
    link: httpsLink.optional(),
    signingProvider: z.enum(SIGNING_PROVIDERS).nullish(),
  })
  .refine((b) => b.status !== undefined || b.link !== undefined, 'nothing to change');

/** PUT /admin/steps/:id/upload-items. Items with an id are renamed; new ones have none. */
export const saveUploadItemsRequest = z.object({
  items: z.array(z.object({ id: id.optional(), label: requiredText(200) })).max(MAX_UPLOAD_ITEMS),
});

/** POST /admin/upload-items/:id/received. received: false puts it back to Still needed. */
export const itemReceivedRequest = z.object({ received: z.boolean().default(true) });

/** POST /admin/projects/:id/phase */
export const movePhaseRequest = z.object({ to: z.literal('project') });

/** For bodies the API ignores (invitations, delete). */
export const emptyRequest = z.object({});

// --------------------------------------------------------------- responses
// Timestamps are ISO strings as Postgres writes them. Unknown fields are
// dropped when a response is checked, so a new database column is never sent
// by accident.

const timestamp = z.string();
const ok = z.object({ ok: z.literal(true) });

export const clientStatus = z.enum(['draft', 'active', 'closed']);
export const projectPhase = z.enum(['onboarding', 'project', 'closed']);

export const uploadItem = z.object({
  id: z.string(),
  label: z.string(),
  status: z.enum(['still_needed', 'received']),
  receivedAt: timestamp.nullable(),
});

export const step = z.object({
  id: z.string(),
  type: z.enum(STEP_TYPES),
  forWhom: z.enum(FOR_WHOM),
  title: z.string(),
  body: z.string(),
  link: z.string().nullable(),
  linkSlot: z.enum(LINK_SLOTS).nullable(),
  sortOrder: z.number(),
  dueAt: timestamp.nullable(),
  status: z.enum(['open', 'done', 'skipped']),
  state: z.enum(STEP_STATES),
  completedAt: timestamp.nullable(),
  /** The client person who confirmed it (acknowledge steps); null when the owner marked it. */
  completedByName: z.string().nullable(),
  completedByOwner: z.boolean(),
  signingProvider: z.enum(SIGNING_PROVIDERS).nullable(),
  linkSentAt: timestamp.nullable(),
  clientOpenedAt: timestamp.nullable(),
  unlocksAfterStepId: z.string().nullable(),
  items: z.array(uploadItem),
});

export const clientSummary = z.object({
  id: z.string(),
  name: z.string(),
  status: clientStatus,
  archivedAt: z.string().nullable(),
  peopleLimit: z.number(),
  peopleActive: z.number(),
  notInvited: z.number(),
  projectId: z.string().nullable(),
  projectName: z.string().nullable(),
  phase: projectPhase.nullable(),
  lastClientSignIn: timestamp.nullable(),
  codesThisMonth: z.number(),
  signInsThisMonth: z.number(),
  openSteps: z.number(),
  overdueSteps: z.number(),
  /** Who has the ball: the client, the owner, or nobody (no open step). */
  waitingOn: z.enum(['client', 'owner']).nullable(),
  lastActivityAt: timestamp.nullable(),
  createdAt: timestamp,
});

export const person = z.object({
  id: z.string(),
  email: z.string(),
  displayName: z.string(),
  active: z.boolean(),
  invitedAt: timestamp.nullable(),
  lastInvitedAt: timestamp.nullable(),
  inviteCount: z.number(),
  lastSignInAt: timestamp.nullable(),
  codesThisMonth: z.number(),
  codesLastMonth: z.number(),
  signInsThisMonth: z.number(),
  signInsLastMonth: z.number(),
});

export const note = z.object({ id: z.string(), body: z.string(), createdAt: timestamp, updatedAt: timestamp });

export const activityEntry = z.object({
  event: z.string(),
  targetType: z.string().nullable(),
  targetId: z.string().nullable(),
  details: z.record(z.string(), z.unknown()),
  at: timestamp,
});

export const inviteResult = z.object({
  personId: z.string(),
  result: z.enum(['sent', 'too_soon', 'failed']),
});

export const listClientsResponse = z.object({ clients: z.array(clientSummary) });

export const clientPageResponse = z.object({
  organization: z.object({
    id: z.string(),
    name: z.string(),
    status: clientStatus,
    peopleLimit: z.number(),
    createdAt: timestamp,
  }),
  projects: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      phase: projectPhase,
      approverPersonId: z.string().nullable(),
      includedRounds: z.number(),
      steps: z.array(step),
    }),
  ),
  people: z.array(person),
  notes: z.array(note),
  activity: z.array(activityEntry),
});

export const createClientResponse = z.object({
  organizationId: z.string(),
  projectId: z.string(),
  status: z.enum(['draft', 'active']),
  invitations: z.array(inviteResult).optional(),
  invitationError: z.string().optional(),
});

/** POST /admin/crm/contacts/:id/invite: turns a lead into a client (same body as Add client). */
export const inviteLeadRequest = createClientRequest;

export const okResponse = ok;

/** Comments on a step (optional per step). Replies to the client and the owner read the same list. */
export const stepComment = z.object({
  id: z.string(),
  authorKind: z.enum(['owner', 'client']),
  /** The client's name as they gave it; null for the owner or when the name is blank. */
  authorName: z.string().nullable(),
  /** The viewer wrote this comment. */
  mine: z.boolean(),
  body: z.string(),
  createdAt: z.string(),
});
export const commentsResponse = z.object({ enabled: z.boolean(), comments: z.array(stepComment) });
export const addCommentRequest = z.object({ body: requiredText(2000) });
export const setCommentsRequest = z.object({ enabled: z.boolean() });
export const invitationsResponse = z.object({ invitations: z.array(inviteResult) });
export const resendInvitationResponse = z.object({ invitation: inviteResult });
export const addPersonResponse = z.object({
  personId: z.string(),
  invitation: inviteResult.optional(),
  invitationError: z.string().optional(),
});
export const removePersonResponse = ok.extend({ signedOut: z.boolean() });
export const addNoteResponse = z.object({ noteId: z.string() });
export const defaultStepsResponse = z.object({
  id: z.string(),
  name: z.string(),
  stage: z.string(),
  updatedAt: timestamp,
  items: z.array(
    z.object({
      type: z.enum(STEP_TYPES),
      forWhom: z.enum(FOR_WHOM),
      title: z.string(),
      body: z.string(),
      link: z.string().nullable(),
      linkSlot: z.enum(LINK_SLOTS).nullable(),
      // Tolerant of a database that has not had 0058 applied yet (then: 2 days, not off).
      reminderDaysBefore: z.number().int().nullable().default(2),
      startsOff: z.boolean().default(false),
    }),
  ),
});

/** GET /admin/clients/:id/signing-counter. Counts are for the whole account, this month (US Eastern). */
export const signingCounterResponse = z.object({
  monthStart: timestamp,
  providers: z.array(
    z.object({ provider: z.enum(SIGNING_PROVIDERS), used: z.number(), limit: z.number() }),
  ),
  /** The tool to use for the next agreement; null when both free allowances are used. */
  suggested: z.enum(SIGNING_PROVIDERS).nullable(),
});

/** GET /admin/documenso/counts. Signed documents from Documenso webhook events (US Eastern months). */
export const documensoCountsResponse = z.object({
  monthStart: timestamp,
  thisMonth: z.number(),
  lastMonth: z.number(),
  allTime: z.number(),
  recipientsSignedThisMonth: z.number(),
});

export const uploadItemsResponse = z.object({ items: z.array(uploadItem) });

// ------------------------------------------------------- client screens

/** A step in one of Home's lists. type and linkSlot let Home say what the owner is doing. */
const stepRef = z.object({
  id: z.string(),
  title: z.string(),
  type: z.enum(STEP_TYPES),
  linkSlot: z.enum(LINK_SLOTS).nullable(),
});

/** A step shown on Home's card. */
const overviewStep = z.object({
  id: z.string(),
  title: z.string(),
  body: z.string(),
  type: z.enum(STEP_TYPES),
  link: z.string().nullable(),
  linkSlot: z.enum(LINK_SLOTS).nullable(),
  state: z.enum(STEP_STATES),
  signingProvider: z.enum(SIGNING_PROVIDERS).nullable(),
});

/** GET /me/overview (Home). project is null when the person has no open project. */
export const overviewResponse = z.object({
  project: z
    .object({
      name: z.string(),
      phase: projectPhase,
      organizationName: z.string(),
      isApprover: z.boolean(),
    })
    .nullable(),
  /** The first open step this person can do. Never a step for the approver when this person is not the approver. */
  nextStep: overviewStep.nullable(),
  /**
   * Only when nextStep is null and this person is not the approver: the first open step
   * waiting on the named approver, so Home can say who has it. Null otherwise.
   */
  approverStep: overviewStep.nullable(),
  stepsDone: z.number(),
  stepsTotal: z.number(),
  /** This person's open steps, without nextStep. */
  waitingOnYou: z.array(stepRef),
  /** Open steps only the approver can do, without approverStep. Always empty for the approver. */
  waitingOnApprover: z.array(stepRef),
  waitingOnOwner: z.array(stepRef),
  contact: z.object({ name: z.string(), title: z.string(), email: z.string() }),
});

export const clientStep = z.object({
  id: z.string(),
  type: z.enum(STEP_TYPES),
  title: z.string(),
  body: z.string(),
  link: z.string().nullable(),
  linkSlot: z.enum(LINK_SLOTS).nullable(),
  state: z.enum(STEP_STATES),
  /** false: a step for the named approver, shown to the rest of the team for information. */
  forYou: z.boolean(),
  signingProvider: z.enum(SIGNING_PROVIDERS).nullable(),
  completedAt: timestamp.nullable(),
  completedByName: z.string().nullable(),
  lockedByTitle: z.string().nullable(),
  lockedBySlot: z.enum(LINK_SLOTS).nullable(),
  items: z.array(uploadItem),
});

/** GET /me/steps (Getting started). */
export const clientStepsResponse = z.object({
  phase: projectPhase.nullable(),
  steps: z.array(clientStep),
});

/** Every error answer: a code, and for invalid_input the field that was refused. */
export const errorResponse = z.object({ error: z.string(), field: z.string().optional() });

// ------------------------------------------------------------------- types

export type StepType = (typeof STEP_TYPES)[number];
export type ForWhom = (typeof FOR_WHOM)[number];
export type LinkSlot = (typeof LINK_SLOTS)[number];
/** What a form sends (before defaults and trimming). */
export type StepItemInput = z.input<typeof stepItem>;
/** What the API works with (after defaults and trimming). */
export type StepItem = z.output<typeof stepItem>;
export type NewClient = z.input<typeof createClientRequest>;
export type Step = z.output<typeof step>;
export type ClientSummary = z.output<typeof clientSummary>;
export type Person = z.output<typeof person>;
export type ClientPage = z.output<typeof clientPageResponse>;
export type InviteResult = z.output<typeof inviteResult>;
export type CreateClientResult = z.output<typeof createClientResponse>;
export type DefaultSteps = z.output<typeof defaultStepsResponse>;
export type StepState = (typeof STEP_STATES)[number];
export type SigningProvider = (typeof SIGNING_PROVIDERS)[number];
export type UploadItem = z.output<typeof uploadItem>;
export type SigningCounter = z.output<typeof signingCounterResponse>;
export type DocumensoCounts = z.output<typeof documensoCountsResponse>;
export type Overview = z.output<typeof overviewResponse>;
export type ClientStep = z.output<typeof clientStep>;
export type ClientSteps = z.output<typeof clientStepsResponse>;


// ----------------------------------------------------------------- CRM (Phase 1)
export const CRM_STAGES = [
  'to_contact', 'contacted', 'meeting_scheduled', 'in_conversation', 'proposal_sent',
  'won', 'nurture', 'lost', 'rfp_applied', 'rfp_expired',
] as const;
export const LIFECYCLES = ['lead', 'client', 'past_client'] as const;
export type Lifecycle = (typeof LIFECYCLES)[number];
export type CrmStage = (typeof CRM_STAGES)[number];
/** Who reached out first: they did (inbound) or you did (outbound). */
export const ORIGINS = ['inbound', 'outbound'] as const;
export type Origin = (typeof ORIGINS)[number];

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const crmTags = z.array(z.string().trim().min(1).max(40)).max(10).default([]);

/** POST /admin/crm/leads */
export const createLeadRequest = z.object({
  organizationName: requiredText(200),
  contactName: requiredText(200),
  email: email.nullish().transform((s) => s ?? ''),
  title: optionalText(200),
  phone: optionalText(60),
  source: optionalText(60),
  origin: z.enum(ORIGINS).nullish().transform((s) => s ?? null),
  need: optionalText(1000),
  nextStep: optionalText(300),
  followUpOn: isoDate.nullish().transform((s) => s ?? null),
  tags: crmTags,
  /** "Create anyway": skip the duplicate warning. */
  force: z.boolean().optional(),
  /** false = Contacts only, no deal on the board (default true, as before). */
  addToPipeline: z.boolean().optional(),
});
export const duplicateMatch = z.object({
  organizationId: z.string(),
  name: z.string(),
  lifecycle: z.string(),
  reasons: z.array(z.enum(['same_email', 'same_name', 'same_domain'])),
});
/** created:false with duplicates means nothing was written; ask the owner, then send force:true. */
export const createLeadResponse = z.object({
  created: z.boolean(),
  organizationId: z.string().optional(),
  dealId: z.string().optional(),
  duplicates: z.array(duplicateMatch).optional(),
});

/**
 * Contacts import (0061). The browser reads the CSV and maps its columns to these fields; the database checks
 * every row again and answers row by row, so a bad cell is reported, not refused for the whole file.
 * Email is optional. A row with no stage stays in Contacts and never reaches the Pipeline.
 */
export const IMPORT_STAGES = ['to_contact', 'contacted', 'meeting_scheduled', 'in_conversation', 'proposal_sent', 'won', 'nurture', 'lost', 'past_client'] as const;
const importCell = (max: number) => z.string().max(max).optional();
export const importRow = z.object({
  line: z.number().int().min(1).max(100000),
  organization: importCell(400),
  contactName: importCell(400),
  email: importCell(400),
  title: importCell(400),
  phone: importCell(200),
  source: importCell(200),
  origin: importCell(40),
  tags: z.array(z.string().max(200)).max(50).optional(),
  note: importCell(6000),
  stage: importCell(60),
  need: importCell(2000),
  nextStep: importCell(600),
  followUpOn: importCell(40),
  valueEstimate: importCell(40),
  doNotContact: importCell(10),
  lastContacted: importCell(40),
});
/** POST /admin/crm/imports. dryRun defaults to true: nothing is written unless the owner presses Import. */
export const importContactsRequest = z.object({
  fileName: z.string().trim().min(1).max(200),
  dryRun: z.boolean().default(true),
  rows: z.array(importRow).min(1).max(2000),
});
export const IMPORT_PROBLEMS = ['no_name', 'too_long', 'too_many_tags', 'bad_email', 'bad_date', 'bad_stage', 'bad_number', 'bad_origin'] as const;
export const IMPORT_WARNINGS = ['stage_from_first_row', 'no_stage_no_deal', 'possible_duplicate', 'same_person_twice'] as const;
export const importContactsResponse = z.object({
  batchId: z.string().nullable(),
  dryRun: z.boolean(),
  summary: z.object({
    rows: z.number(), add: z.number(), duplicate: z.number(), problem: z.number(),
    organizations: z.number(), contacts: z.number(), deals: z.number(),
  }),
  rows: z.array(z.object({
    line: z.number(),
    status: z.enum(['add', 'duplicate', 'problem']),
    problems: z.array(z.enum(IMPORT_PROBLEMS)),
    warnings: z.array(z.enum(IMPORT_WARNINGS)),
    match: z.object({ organizationId: z.string(), name: z.string(), reasons: z.array(z.enum(['same_email', 'same_name', 'same_domain'])) }).nullable(),
  })),
});
export const importBatch = z.object({
  id: z.string(),
  fileName: z.string(),
  createdAt: z.string(),
  rowsTotal: z.number(),
  organizationsAdded: z.number(),
  contactsAdded: z.number(),
  dealsAdded: z.number(),
  rowsSkipped: z.number(),
  undoneAt: z.string().nullable(),
  organizationsRemoved: z.number().nullable(),
  canUndo: z.boolean(),
});
export const importBatchesResponse = z.array(importBatch);
export const undoImportResponse = z.object({
  removed: z.number(),
  kept: z.array(z.object({ organizationId: z.string(), name: z.string() })),
});

/**
 * What the client sees in their portal right now, shown on the hub's sales side
 * (pipeline cards and the contacts list). Same rows as the client list, so the
 * hub and the portal can never disagree. Null for a lead (no portal yet).
 */
export const portalStage = z.object({
  status: clientStatus,
  phase: projectPhase.nullable(),
  waitingOn: z.enum(['client', 'owner']).nullable(),
  openSteps: z.number(),
  overdueSteps: z.number(),
});
export type PortalStage = z.output<typeof portalStage>;

export const crmBoardCard = z.object({
  dealId: z.string(),
  organizationId: z.string(),
  organizationName: z.string(),
  stage: z.enum(CRM_STAGES),
  contactName: z.string().nullable(),
  contactEmail: z.string().nullable(),
  source: z.string().nullable(),
  followUpOn: z.string().nullable(),
  nextStep: z.string().nullable(),
  lifecycle: z.enum(LIFECYCLES),
  proposalSentAt: z.string().nullable(),
  valueEstimate: z.number().nullable(),
  lostReason: z.string().nullable(),
  /** True when the contact carries the RFP label (it then uses its own stages). */
  isRfp: z.boolean().default(false),
  portalStage: portalStage.nullable(),
});
export const crmBoardResponse = z.object({ cards: z.array(crmBoardCard) });

/** A person on a CRM record (add or change). Notes only until invited to the portal. */
export const crmContactPersonRequest = z.object({
  name: requiredText(120),
  /** Required: it ties the sales contact to the portal person with the same email. */
  email,
  title: optionalText(200),
  phone: optionalText(60),
  /** The record's main contact (at most one; ticking it clears the others). Left out on an edit: unchanged; on an add: not main. */
  isMain: z.boolean().optional(),
});

/** POST /admin/crm/contacts/:id/portal-people/:personId: edit a portal person from the Client portal tab.
 * Their portal name, and the matching sales contact (made if missing). The sign-in email is not changed here. Owner only. */
export const crmPortalPersonRequest = z.object({
  name: requiredText(120),
  title: optionalText(200),
  phone: optionalText(60),
  isMain: z.boolean().optional(),
});

/** POST /admin/crm/contacts/:id/organization: edit the record's name, source and origin. Owner only. */
export const updateOrganizationRequest = z.object({
  name: requiredText(200),
  source: optionalText(60),
  origin: z.enum(ORIGINS).nullish().transform((s) => s ?? null),
});

/** POST /admin/crm/duplicates: records that may be the same company or person. Read only. */
export const duplicatesRequest = z.object({
  name: z.string().max(200).default(''),
  emails: z.array(z.string().max(320)).max(20).default([]),
  excludeOrganizationId: z.string().nullish().transform((s) => s ?? null),
});
export const duplicatesResponse = z.object({
  matches: z.array(z.object({
    organizationId: z.string(),
    name: z.string(),
    lifecycle: z.enum(LIFECYCLES),
    reasons: z.array(z.enum(['same_email', 'same_name', 'same_domain'])),
  })),
});

/** POST /admin/crm/contacts/:id/merge: move everything from mergeId into this record and remove mergeId. Owner only. */
export const mergeOrganizationsRequest = z.object({ mergeId: id });
export const mergeOrganizationsResponse = z.object({ ok: z.boolean(), organizationId: id });

export const crmContactRow = z.object({
  organizationId: z.string(),
  name: z.string(),
  lifecycle: z.enum(LIFECYCLES),
  tags: z.array(z.string()),
  source: z.string().nullable(),
  origin: z.enum(ORIGINS).nullable(),
  contactName: z.string().nullable(),
  stage: z.enum(CRM_STAGES).nullable(),
  followUpOn: z.string().nullable(),
  /** When the contact entered the funnel (its deal's created date); the Contacts page filters year and month by it. */
  createdAt: z.string().nullish().transform((s) => s ?? null),
  lastActivityAt: z.string().nullable(),
  portalStage: portalStage.nullable(),
  /** False while the client is archived (no portal access). */
  active: z.boolean(),
  /** Every email on the client (portal people and CRM contacts), for searching. */
  emails: z.array(z.string()),
  /** Everyone on the organization, for the list and for searching by person. */
  people: z.array(z.object({
    name: z.string(),
    email: z.string().nullable(),
    title: z.string().nullable(),
    isMain: z.boolean(),
    /** True once the person is invited to the portal. */
    portalAccess: z.boolean(),
  })),
  /** Set when a lead that arrived by itself looks like another record. A label, never a merge. */
  possibleDuplicateOf: z.string().nullable(),
});
export const crmContactsResponse = z.object({ contacts: z.array(crmContactRow) });

export const crmRecordResponse = z.object({
  organization: z.object({
    id: z.string(),
    name: z.string(),
    lifecycle: z.enum(LIFECYCLES),
    source: z.string().nullable(),
    origin: z.enum(ORIGINS).nullable(),
    tags: z.array(z.string()),
    createdAt: z.string(),
    archivedAt: z.string().nullable(),
    possibleDuplicateOf: z.string().nullable(),
    possibleDuplicateName: z.string().nullable(),
  }),
  contacts: z.array(z.object({
    id: z.string(),
    name: z.string(),
    email: z.string().nullable(),
    title: z.string().nullable(),
    phone: z.string().nullable(),
    isMain: z.boolean(),
    portalAccess: z.boolean(),
  })),
  deals: z.array(z.object({
    id: z.string(),
    title: z.string(),
    need: z.string().nullable(),
    stage: z.enum(CRM_STAGES),
    nextStep: z.string().nullable(),
    followUpOn: z.string().nullable(),
    valueEstimate: z.number().nullable(),
    wonAt: z.string().nullable(),
    lostReason: z.string().nullable(),
    proposalSentAt: z.string().nullable(),
    proposalUrl: z.string().nullable(),
  })),
  timeline: z.array(z.object({
    id: z.number(),
    kind: z.enum(['note', 'call', 'email', 'lead_created', 'stage_change', 'invited', 'booking']),
    title: z.string(),
    body: z.string().nullable(),
    createdAt: z.string(),
  })),
  /** The portal side of the record. Null for a lead (no portal access). */
  portal: z.object({
    status: z.string(),
    projectName: z.string().nullable(),
    phase: z.string().nullable(),
    stepsDone: z.number(),
    stepsTotal: z.number(),
    waitingOnOwner: z.number(),
    people: z.array(z.object({
      name: z.string().nullable(),
      email: z.string(),
      invitedAt: z.string().nullable(),
      lastSignInAt: z.string().nullable(),
    })),
  }).nullable(),
  /** Portal events for the timeline: invites, first sign-ins, steps done and so on. */
  portalActivity: z.array(z.object({
    event: z.string(),
    at: z.string(),
    who: z.string().nullable(),
    stepTitle: z.string().nullable(),
  })),
});

/** POST /admin/crm/deals/:id/stage */
export const moveStageRequest = z
  .object({ stage: z.enum(CRM_STAGES), lostReason: optionalText(500) })
  .refine((b) => b.stage !== 'lost' || !!b.lostReason, { message: 'Lost needs a reason', path: ['lostReason'] });
/** Stages a deal can be added to from Contacts, or moved to in a batch (Won and Lost need a client or a reason). */
export const PIPELINE_ENTRY_STAGES = ['to_contact', 'contacted', 'meeting_scheduled', 'in_conversation', 'nurture'] as const;
export const pipelineSettingsResponse = z.object({
  newLimit: z.number(), contactedLimit: z.number(), cardsPerColumn: z.number(), quietDays: z.number(),
});
/** POST /admin/crm/pipeline/add: tick contacts in Contacts, put them on the board. force = go past a column limit. */
export const addToPipelineRequest = z.object({
  organizationIds: z.array(z.string().uuid()).min(1).max(500),
  stage: z.enum(PIPELINE_ENTRY_STAGES).default('to_contact'),
  force: z.boolean().optional(),
});
export const addToPipelineResponse = z.object({
  added: z.number(),
  stage: z.enum(PIPELINE_ENTRY_STAGES),
  skipped: z.array(z.object({ organizationId: z.string(), reason: z.enum(['not_found', 'not_a_lead', 'has_deal']) })),
  /** Set when nothing was written because the column would pass its limit: ask once, then send force:true. */
  needsConfirm: z.object({ current: z.number(), adding: z.number(), limit: z.number() }).nullable(),
});
export const quietLead = z.object({
  dealId: z.string(), organizationId: z.string(), organizationName: z.string(),
  stage: z.enum(CRM_STAGES), contactName: z.string().nullable(), lastActivityAt: z.string(), daysQuiet: z.number(),
});
export type QuietLead = z.output<typeof quietLead>;
export const quietLeadsResponse = z.object({ leads: z.array(quietLead) });
/** POST /admin/crm/pipeline/move: one stage for many deals (the quiet-leads "Move to Nurture"). */
export const moveStagesRequest = z.object({
  dealIds: z.array(z.string().uuid()).min(1).max(200),
  stage: z.enum(PIPELINE_ENTRY_STAGES),
});
export const moveStagesResponse = z.object({ moved: z.number(), stage: z.enum(PIPELINE_ENTRY_STAGES) });
/** POST /admin/crm/deals/:id/proposal-sent: true = owner says it was sent, false = undo. */
export const proposalSentRequest = z.object({ sent: z.boolean() });
export const proposalSentResponse = z.object({ proposalSentAt: z.string().nullable() });
/**
 * POST /admin/crm/deals/:id/proposal: the proposal's value (dollars, null clears it) and an
 * optional https link to the file (Drive). The value stays on the deal when it is Won.
 */
export const setProposalRequest = z.object({
  value: z.number().min(0).max(10_000_000).nullable(),
  url: z.string().trim().max(500).refine((u) => u === '' || /^https:\/\//.test(u), { message: 'Use a link that starts with https://' }).nullish()
    .transform((u) => u || null),
});
export const setProposalResponse = z.object({ value: z.number().nullable(), url: z.string().nullable() });

/** GET /admin/crm/revenue: Won and Lost deal values by month, plus what is still open. */
export const crmRevenueResponse = z.object({
  months: z.array(z.object({
    month: z.string(), wonCount: z.number(), wonValue: z.number(), lostCount: z.number(), lostValue: z.number(),
  })),
  openValue: z.number(),
  openWithoutValue: z.number(),
  wonWithoutValue: z.number(),
});

/** POST /admin/crm/contacts/:id/notes */
export const addCrmNoteRequest = z.object({ body: requiredText(4000) });
/** POST /admin/crm/deals/:id/follow-up */
export const setFollowUpRequest = z.object({
  followUpOn: isoDate.nullish().transform((s) => s ?? null),
  nextStep: optionalText(300),
});
/** GET /admin/crm/today: open tasks and the deals that have a follow-up date. */
export const crmTask = z.object({
  id: z.string(),
  title: z.string(),
  dueOn: isoDate.nullable(),
  done: z.boolean(),
  organizationId: z.string().nullable(),
  organizationName: z.string().nullable(),
});
export const crmFollowUp = z.object({
  dealId: z.string(),
  organizationId: z.string(),
  organizationName: z.string(),
  stage: z.enum(CRM_STAGES),
  followUpOn: isoDate,
  nextStep: z.string().nullable(),
});
export const crmCall = z.object({
  uid: z.string(),
  title: z.string(),
  startsAt: z.string(),
  organizationId: z.string(),
  organizationName: z.string(),
});
/** An onboarding step of a client that is waiting on the owner. */
export const crmClientStep = z.object({
  stepId: z.string(),
  title: z.string(),
  dueAt: z.string().nullable(),
  organizationId: z.string(),
  organizationName: z.string(),
  /** What the owner has to do: add the link, list the documents needed, confirm it is done, or the owner's own step. */
  reason: z.enum(['add_link', 'list_documents', 'confirm_done', 'owner_step']).default('owner_step'),
});
export const crmTodayResponse = z.object({
  tasks: z.array(crmTask),
  followUps: z.array(crmFollowUp),
  calls: z.array(crmCall),
  clientSteps: z.array(crmClientStep),
});

/** POST /admin/crm/tasks */
export const addTaskRequest = z.object({
  title: requiredText(300),
  dueOn: isoDate.nullish().transform((s) => s ?? null),
  organizationId: z.string().uuid().nullish().transform((s) => s ?? null),
});
export const addTaskResponse = z.object({ id: z.string() });
/** POST /admin/crm/tasks/:id/done */
export const setTaskDoneRequest = z.object({ done: z.boolean() });

export type CrmTask = z.output<typeof crmTask>;
export type CrmFollowUp = z.output<typeof crmFollowUp>;
export type CrmCall = z.output<typeof crmCall>;
export type CrmClientStep = z.output<typeof crmClientStep>;
/** GET /admin/crm/funnel: counts by source and stage, and the tracked links. */
/** Counts by category: Lead (New, Contacted, Call booked), Opportunity (Qualified, Proposal sent), Client (Won), Later (Nurture), Closed (Lost). */
const funnelCounts = {
  lead: z.number(),
  opportunity: z.number(),
  client: z.number(),
  closed: z.number(),
  /** Nurture: waiting for a later follow-up. Not lost, so not in `closed`. */
  later: z.number(),
  total: z.number(),
  /** Total proposal value of the Won deals (the clients this source or origin brought in). */
  clientValue: z.number(),
};
export const funnelRow = z.object({ source: z.string(), ...funnelCounts });
export const funnelOriginRow = z.object({ origin: z.enum(['inbound', 'outbound', 'unknown']), ...funnelCounts });
export const trackedLink = z.object({
  id: z.string(),
  slug: z.string(),
  label: z.string(),
  createdAt: z.string(),
  leads: z.number(),
});
export const crmFunnelResponse = z.object({
  sources: z.array(funnelRow),
  origins: z.array(funnelOriginRow),
  links: z.array(trackedLink),
  /** Count and proposal value per source, origin and stage, for the chosen period (slice on the screen). */
  cells: z.array(z.object({ source: z.string(), origin: z.string(), stage: z.string(), count: z.number(), value: z.number() })),
  /** New contacts per month of the chosen year, by source and stage. */
  monthly: z.array(z.object({ month: z.number(), source: z.string(), stage: z.string(), count: z.number() })),
});

/** POST /admin/crm/links. The slug is made from the label (lowercase words joined by hyphens). */
export const addLinkRequest = z.object({ label: requiredText(60) });
export const addLinkResponse = z.object({ id: z.string(), slug: z.string() });

/**
 * GET /admin/clients/:id/preview?personId=: the portal as one person of that
 * client sees it (Home and Getting started), read only. Without personId, the
 * first person with portal access is used.
 */
export const clientPreviewResponse = z.object({
  organizationName: z.string(),
  people: z.array(z.object({ id: z.string(), name: z.string().nullable(), email: z.string() })),
  personId: z.string().nullable(),
  overview: overviewResponse.nullable(),
  steps: clientStepsResponse.nullable(),
});
export type ClientPreview = z.output<typeof clientPreviewResponse>;

/** GET /admin/staff: the staff accounts (owner and assistant). */
export const staffMember = z.object({
  id: z.string(),
  email: z.string(),
  role: z.enum(['owner', 'assistant']),
  active: z.boolean(),
  createdAt: z.string(),
  hasSignedIn: z.boolean(),
  lastSignInAt: z.string().nullable(),
  you: z.boolean(),
});
export const staffListResponse = z.object({ staff: z.array(staffMember) });
/** POST /admin/staff (owner only, asks for the authenticator code again). */
export const addAssistantRequest = z.object({ email, totpCode });
export const addAssistantResponse = z.object({ id: z.string() });
/** POST /admin/staff/:id/remove (owner only, assistants only, asks for the code again). */
export const removeStaffRequest = z.object({ totpCode });
export type StaffMember = z.output<typeof staffMember>;

export type FunnelRow = z.output<typeof funnelRow>;
export type FunnelOriginRow = z.output<typeof funnelOriginRow>;
export type TrackedLink = z.output<typeof trackedLink>;
export type CrmRecord = z.output<typeof crmRecordResponse>;
export type CrmBoardCard = z.output<typeof crmBoardCard>;
export type CrmContactRow = z.output<typeof crmContactRow>;

/** "contacts[0].email" style name of a refused field, as the API reports it. */
export function fieldName(path: readonly PropertyKey[]): string {
  if (path.length === 0) return 'body';
  return path
    .map((p, i) => (typeof p === 'number' ? `[${p}]` : i === 0 ? String(p) : `.${String(p)}`))
    .join('');
}

// ------------------------------------------------------- team messages
// One team chat plus a comment thread on each contact's record. Staff only.

/** The emoji a person can react with (the database allows the same six). */
export const REACTION_EMOJI = ['👍', '💙', '😂', '🎉', '👀', '✅'] as const;
export type ReactionEmoji = (typeof REACTION_EMOJI)[number];
export const teamReaction = z.object({
  emoji: z.enum(REACTION_EMOJI),
  count: z.number(),
  /** Whether you added this one. */
  mine: z.boolean(),
  /** Who added it, in order. */
  by: z.array(z.enum(['owner', 'assistant'])),
});
export const teamMessage = z.object({
  id: z.string(),
  body: z.string(),
  createdAt: z.string(),
  authorRole: z.enum(['owner', 'assistant']),
  authorEmail: z.string(),
  mine: z.boolean(),
  mentionsMe: z.boolean(),
  reactions: z.array(teamReaction),
});
export const teamListResponse = z.object({
  messages: z.array(teamMessage),
  /** When this person last opened the conversation (before this open), to mark where new ones start. */
  previousReadAt: z.string().nullable(),
});
/** POST /admin/team/messages. organizationId = a comment on that contact; otherwise channelId (none = General). */
export const postTeamMessageRequest = z.object({
  organizationId: z.string().optional(),
  channelId: z.string().optional(),
  body: requiredText(4000),
});
export const teamSummaryResponse = z.object({
  teamUnread: z.number(),
  mentionsUnread: z.number(),
  totalUnread: z.number(),
  /** Open channels, General first. */
  channels: z.array(z.object({ id: z.string(), name: z.string(), isGeneral: z.boolean(), unread: z.number(), mentions: z.number() })),
  records: z.array(z.object({ organizationId: z.string(), organizationName: z.string(), unread: z.number() })),
  /** The other staff roles an @mention can name. */
  staff: z.array(z.enum(['owner', 'assistant'])),
});
/** POST /admin/team/messages/:id/reactions: adds the emoji, or takes it off if you already added it. */
export const reactRequest = z.object({ emoji: z.enum(REACTION_EMOJI) });
export const reactResponse = z.object({ reacted: z.boolean() });

/** POST /admin/team/channels (owner only). */
export const createChannelRequest = z.object({ name: requiredText(40) });
export const createChannelResponse = z.object({ id: z.string() });
/** PATCH /admin/team/channels/:id (owner only). */
export const renameChannelRequest = z.object({ name: requiredText(40) });
/** Client notifications (staff only): one line per thing a client wrote, on my own list. */
export const clientItem = z.object({
  id: z.string(),
  organizationId: z.string(),
  organizationName: z.string(),
  area: z.enum(['message', 'step', 'deliverable', 'requirement']),
  context: z.string().nullable(),
  authorName: z.string().nullable(),
  preview: z.string(),
  createdAt: z.string(),
  read: z.boolean(),
  /** The step, deliverable or requirement the comment belongs to; null for project messages. */
  targetId: z.string().nullable(),
});
export const clientItemsResponse = z.object({ unread: z.number(), items: z.array(clientItem) });
/** POST /admin/client-notifications/read: no ids = every item on my list. */
export const markClientItemsRequest = z.object({ ids: z.array(z.string().uuid()).max(200).default([]), read: z.boolean() });
/** POST /admin/client-notifications/delete */
export const deleteClientItemsRequest = z.object({ ids: z.array(z.string().uuid()).min(1).max(200) });
export type ClientItem = z.output<typeof clientItem>;
export type TeamMessage = z.output<typeof teamMessage>;
export type TeamSummaryResponse = z.output<typeof teamSummaryResponse>;

// ------------------------------------------------------------ hub calendar (step 1b)

/** A calendar linked by a private iCal link. The link itself is never sent back. */
export const calendarLink = z.object({
  id: z.string(),
  name: z.string(),
  shown: z.boolean(),
  createdAt: z.string().optional(),
});
export const calendarLinksResponse = z.object({ links: z.array(calendarLink) });

/** POST /admin/calendar/links: the pasted link (webcal or https). */
export const addCalendarLinkRequest = z.object({
  url: z.string().trim().min(20).max(2000),
});

/** PATCH /admin/calendar/links/:id: tick a calendar on or off, or rename it. */
export const updateCalendarLinkRequest = z
  .object({
    shown: z.boolean().optional(),
    name: z.string().trim().min(1).max(200).optional(),
  })
  .refine((v) => v.shown !== undefined || v.name !== undefined, 'nothing to change');

/** One event on the Calendar page: a calendar appointment or a booked Cal.com call. */
export const calendarEvent = z.object({
  id: z.string(),
  title: z.string(),
  startsAt: z.string(),
  endsAt: z.string().nullable(),
  allDay: z.boolean(),
  source: z.enum(['calendar', 'booking']),
  calendarId: z.string().nullable(),
  calendarName: z.string().nullable(),
});
export const calendarEventsResponse = z.object({
  calendars: z.array(calendarLink),
  events: z.array(calendarEvent),
  /** Calendars whose feed could not be read right now (names only). */
  unreadable: z.array(z.string()),
});
export type CalendarLink = z.output<typeof calendarLink>;
export type CalendarEvent = z.output<typeof calendarEvent>;

// ------------------------------------------------------------------- actions
/** Actions: things the owner asks a client to do. Sent from the admin portal, listed on the client's Actions page. */
export const ACTION_KINDS = ['documents', 'invoice', 'other'] as const;
export const actionRecord = z.object({
  id: z.string(),
  kind: z.enum(ACTION_KINDS),
  title: z.string(),
  note: z.string(),
  linkUrl: z.string().nullable(),
  dueOn: z.string().nullable(),
  status: z.enum(['open', 'done', 'cancelled']),
  createdAt: z.string(),
  closedAt: z.string().nullable(),
  /** The onboarding step it was sent from, if any. A step action closes when its step does. */
  stepId: z.string().nullable().optional(),
  /** The file sent with it (an invoice as a file), and its name while the file still exists. */
  documentId: z.string().nullable().optional(),
  fileName: z.string().nullable().optional(),
  /** Who closed it: the client (documents, other) or the owner. */
  closedBy: z.enum(['client', 'owner']).nullable(),
});
export const actionsResponse = z.object({ actions: z.array(actionRecord) });
/** POST /admin/clients/:id/actions (owner only). linkUrl is for an invoice: https only. */
export const createActionRequest = z.object({
  kind: z.enum(ACTION_KINDS),
  title: requiredText(200),
  note: z.string().trim().max(2000).default(''),
  linkUrl: z.string().trim().url().max(500).startsWith('https://').optional(),
  dueOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
});
/** POST /admin/steps/:id/action (owner only): send this onboarding step to the client as an action. documentId: an invoice file already uploaded to Files. */
export const sendStepActionRequest = z.object({ documentId: z.string().uuid().optional() });

/** POST /admin/actions/:id/status (owner only): mark Done, cancel, or reopen. */
export const setActionStatusRequest = z.object({ status: z.enum(['open', 'done', 'cancelled']) });

// ------------------------------------------------------------ deliverables (Phase 5a)
/** A comment on a round. Never edited or deleted. */
export const roundComment = z.object({
  id: z.string(),
  authorKind: z.enum(['owner', 'client']),
  authorName: z.string().nullable(),
  body: z.string(),
  createdAt: z.string(),
});
/** One version of a deliverable posted for review: a file in Files, or (final delivery only) a link. */
export const roundRecord = z.object({
  id: z.string(),
  roundNo: z.number(),
  /** True when the round is beyond the project's included rounds. */
  extra: z.boolean(),
  dueOn: z.string(),
  postedAt: z.string(),
  note: z.string(),
  linkUrl: z.string().nullable(),
  /** Closed by a decision; never changes again. */
  frozen: z.boolean(),
  document: z.object({ id: z.string(), name: z.string(), size: z.number(), available: z.boolean() }).nullable(),
  firstViewedAt: z.string().nullable(),
  /** The approver's decision; once there, the round is closed. */
  decision: z.object({ outcome: z.enum(['approved', 'changes_requested']), decidedAt: z.string() }).nullable(),
  comments: z.array(roundComment),
});
/** state is derived: locked = an earlier deliverable is not approved yet. */
export const deliverableRecord = z.object({
  id: z.string(),
  kind: z.enum(['design_document', 'module']),
  title: z.string(),
  sortOrder: z.number(),
  isFinal: z.boolean(),
  reviewDays: z.number(),
  approvedAt: z.string().nullable(),
  state: z.enum(['locked', 'waiting_owner', 'in_review', 'approved']),
  /** How many rounds the project includes (the rest are extra rounds). */
  includedRounds: z.number(),
  rounds: z.array(roundRecord),
});
/** GET /admin/projects/:id/deliverables (staff). */
export const adminDeliverablesResponse = z.object({
  phase: z.enum(['onboarding', 'project', 'closed']),
  deliverables: z.array(deliverableRecord),
});
/** Every write answers with the whole ordered list. */
export const deliverablesResponse = z.object({ deliverables: z.array(deliverableRecord) });
/** GET /me/deliverables (client): their own organization's current project only; empty during onboarding. */
export const clientDeliverablesResponse = z.object({
  phase: z.enum(['onboarding', 'project', 'closed']).nullable(),
  projectName: z.string().nullable(),
  /** True for the one person named to approve; only they see Approve and Request changes. */
  isApprover: z.boolean(),
  deliverables: z.array(deliverableRecord),
});
/** POST /admin/projects/:id/deliverables (owner only). */
export const addDeliverableRequest = z.object({
  title: requiredText(200),
  isFinal: z.boolean().optional(),
  reviewDays: z.number().int().min(1).max(30).optional(),
});
/** PATCH /admin/deliverables/:id (owner only). */
export const updateDeliverableRequest = z
  .object({
    title: requiredText(200).optional(),
    isFinal: z.boolean().optional(),
    reviewDays: z.number().int().min(1).max(30).optional(),
  })
  .refine((b) => Object.keys(b).length > 0, 'nothing to change');
/** POST /admin/deliverables/:id/rounds (owner only): a file already in Files (the owner's folder), or a link on the final delivery. */
export const postRoundRequest = z
  .object({
    documentId: z.string().uuid().optional(),
    linkUrl: z.string().trim().url().max(500).startsWith('https://').optional(),
    note: z.string().trim().max(2000).default(''),
  })
  .refine((b) => (b.documentId ? 1 : 0) + (b.linkUrl ? 1 : 0) === 1, 'send a file or a link, not both');
/** POST /me/rounds/:id/decision (the named approver only). Request changes needs a comment. */
export const decideRoundRequest = z.object({
  outcome: z.enum(['approved', 'changes_requested']),
  comment: z.string().trim().max(4000).default(''),
});
/** POST /me/rounds/:id/comments and POST /admin/rounds/:id/comments (owner only). */
export const addRoundCommentRequest = z.object({ body: requiredText(4000) });
/** GET and POST /me/project-comments, GET and POST /admin/projects/:id/comments (POST owner only): the project conversation. */
export const projectCommentsResponse = z.object({ comments: z.array(roundComment) });
// ------------------------------------------------------------------- client inbox (0060)
const inboxArea = z.enum(['message', 'step', 'deliverable', 'requirement']);
/** GET /admin/client-inbox: who wrote lately or has something unread, unread first. Counts are per staff member. */
export const clientInboxResponse = z.object({
  unreadTotal: z.coerce.number(),
  clients: z.array(
    z.object({
      organizationId: z.string(),
      name: z.string(),
      unread: z.coerce.number(),
      lastAt: z.string(),
      projectId: z.string().nullable(),
      last: z.object({ area: inboxArea, context: z.string().nullable(), body: z.string(), authorName: z.string().nullable() }).nullable(),
    }),
  ),
});
/** GET /admin/client-inbox/:organizationId: one client's conversation across all four places. */
export const clientInboxThreadResponse = z.object({
  organizationId: z.string(),
  name: z.string(),
  projectId: z.string().nullable(),
  comments: z.array(
    z.object({
      id: z.string(),
      area: inboxArea,
      context: z.string().nullable(),
      body: z.string(),
      createdAt: z.string(),
      fromClient: z.boolean(),
      authorName: z.string().nullable(),
    }),
  ),
});
export type ClientInboxResponse = z.output<typeof clientInboxResponse>;
export type ClientInboxThreadResponse = z.output<typeof clientInboxThreadResponse>;
/** POST /admin/deliverables/:id/move (owner only). */
export const moveDeliverableRequest = z.object({ direction: z.enum(['up', 'down']) });

// ------------------------------------------------------------------- invoices (Phase 6a)
/** US or Canadian dollars; amounts are whole cents and are never converted. */
export const invoiceCurrency = z.enum(['USD', 'CAD']);
export const invoiceStatus = z.enum(['draft', 'sent', 'paid']);
const invoiceDocument = z.object({ id: z.string(), name: z.string() }).nullable();
/** What the staff list and the client page read. */
export const invoiceRecord = z.object({
  id: z.string(),
  organizationId: z.string(),
  organizationName: z.string(),
  projectId: z.string(),
  projectName: z.string(),
  deliverableId: z.string().nullable(),
  deliverableTitle: z.string().nullable(),
  label: z.string(),
  amountCents: z.number().int(),
  currency: invoiceCurrency,
  status: invoiceStatus,
  sentOn: isoDate.nullable(),
  followUpOn: isoDate.nullable(),
  paidOn: isoDate.nullable(),
  link: z.string().nullable(),
  document: invoiceDocument,
  overdue: z.boolean(),
  createdAt: z.string(),
});
export const invoicesResponse = z.object({ invoices: z.array(invoiceRecord) });
/** What a client sees of an invoice: no follow-up date, no overdue flag, no other client details. */
export const clientInvoiceRecord = invoiceRecord.omit({ organizationId: true, organizationName: true, projectId: true, followUpOn: true, overdue: true });
export const clientInvoicesResponse = z.object({ invoices: z.array(clientInvoiceRecord) });
const invoiceFields = {
  label: requiredText(120),
  amountCents: z.number().int().positive().max(100_000_000_000),
  currency: invoiceCurrency.default('USD'),
  deliverableId: z.string().uuid().nullish(),
  documentId: z.string().uuid().nullish(),
  link: z.string().trim().url().max(2000).startsWith('https://').nullish(),
  followUpOn: isoDate.nullish(),
};
/** POST /admin/projects/:id/invoices (owner only): always starts as a draft. */
export const addInvoiceRequest = z.object(invoiceFields);
/** PATCH /admin/invoices/:id (owner only): a sent or paid invoice keeps its amount and currency. */
export const updateInvoiceRequest = z.object(invoiceFields);
/** POST /admin/invoices/:id/status (owner only). */
export const setInvoiceStatusRequest = z.object({ status: z.enum(['sent', 'paid']) });

// ------------------------------------------------------------------- requirements (Phase 6b)
export const requirementStatus = z.enum(['new', 'small', 'in_scope', 'change_request', 'done']);
/** What the client and the owner read. The client's copy leaves out the organization and project ids. */
export const requirementRecord = z.object({
  id: z.string(),
  organizationId: z.string().optional(),
  organizationName: z.string().optional(),
  projectId: z.string().optional(),
  projectName: z.string().optional(),
  deliverableId: z.string().nullable(),
  deliverableTitle: z.string().nullable(),
  body: z.string(),
  status: requirementStatus,
  /** 1, 2, 3 ... per project; set when the owner first marks it a change request. */
  crNumber: z.number().int().nullable(),
  /** "CR-1". */
  crLabel: z.string().nullable(),
  /** The owner's note on extra time and price; only on a change request. */
  impactNote: z.string().nullable(),
  /** A change request that the named approver has not approved yet. */
  awaitingApprover: z.boolean(),
  approvedAt: z.string().nullable(),
  approvedByName: z.string().nullable(),
  submittedByName: z.string().nullable(),
  createdAt: z.string(),
  attachments: z.array(z.object({ id: z.string(), link: z.string().nullable(), document: z.object({ id: z.string(), name: z.string() }).nullable() })),
  comments: z.array(roundComment),
});
export const adminRequirementsResponse = z.object({ requirements: z.array(requirementRecord) });
export const clientRequirementsResponse = z.object({
  projectName: z.string().nullable(),
  phase: z.string().nullable(),
  /** True for the one person who approves change requests. */
  isApprover: z.boolean(),
  requirements: z.array(requirementRecord),
});
/** POST /me/requirements: text, optional https links, optional files already in Files, optional deliverable. */
export const addRequirementRequest = z.object({
  body: requiredText(4000),
  deliverableId: z.string().uuid().nullish(),
  links: z.array(z.string().trim().url().max(2000).startsWith('https://')).max(5).default([]),
  documentIds: z.array(z.string().uuid()).max(5).default([]),
});
/** POST /admin/requirements/:id/status (owner only). A change request needs an impact note (kept from before if already set). */
export const triageRequirementRequest = z.object({
  status: requirementStatus,
  impactNote: z.string().trim().max(4000).optional(),
});

// ------------------------------------------------------------------- "This week" note (Phase 6c)
/** One note. Newest first in the lists; the first is "This week". Never edited: a correction is a new note. */
export const weeklyUpdateRecord = z.object({
  id: z.string(),
  summary: z.string(),
  progress: z.string(),
  nextMilestone: z.string(),
  decisionsNeeded: z.string(),
  publishedAt: z.string(),
});
export const weeklyUpdatesResponse = z.object({ updates: z.array(weeklyUpdateRecord) });
/** POST /admin/projects/:id/weekly-updates (owner only). Only the summary is required. */
export const publishWeeklyUpdateRequest = z.object({
  summary: requiredText(2000),
  progress: z.string().trim().max(2000).default(''),
  nextMilestone: z.string().trim().max(2000).default(''),
  decisionsNeeded: z.string().trim().max(2000).default(''),
});

// ------------------------------------------------------------------- notifications and reminders (Phase 7)
/** One line in the bell. The title is plain words and never holds comment text. */
export const notificationRecord = z.object({
  id: z.string(),
  event: z.string(),
  title: z.string(),
  /** A path inside the portal, such as "/project". */
  link: z.string(),
  createdAt: z.string(),
  read: z.boolean(),
});
export const notificationsResponse = z.object({ unread: z.number().int(), items: z.array(notificationRecord) });
/** POST /me/notifications/read: one notification, or all of them when no id is given. */
export const readNotificationsRequest = z.object({ notificationId: z.string().uuid().optional() });
export const remindersSetting = z.object({ remindersOn: z.boolean() });
export const setRemindersRequest = z.object({ on: z.boolean() });
export const overdueItem = z.object({
  kind: z.enum(['step', 'action', 'round']),
  targetId: z.string(),
  organizationId: z.string(),
  organizationName: z.string(),
  title: z.string(),
  dueOn: z.string(),
  businessDaysOverdue: z.number().int(),
});
/** The owner's list: 3 or more business days overdue, most overdue first. No email goes to the client. */
export const overdueResponse = z.object({ items: z.array(overdueItem) });
export const reminderKind = z.enum(['step', 'action', 'deliverable']);
export const reminderSettingItem = z.object({
  kind: reminderKind,
  id: z.string(),
  title: z.string(),
  dueOn: z.string().nullable(),
  /** Days before the due date; null means no reminder. */
  days: z.number().int().nullable(),
});
export const reminderSettingsResponse = z.object({ items: z.array(reminderSettingItem) });
export const setReminderDaysRequest = z.object({
  kind: reminderKind,
  targetId: z.string().uuid(),
  days: z.number().int().min(1).max(14).nullable(),
});

// ------------------------------------------------------------------- approval export (R38)
/** One line of the owner's approval record: an approval, a change request, or an activity log entry. */
export const approvalExportRow = z.object({
  section: z.enum(['Approval', 'Change request', 'Activity']),
  when: z.string(),
  who: z.string().nullable(),
  what: z.string().nullable(),
  round: z.number().int().nullable(),
  result: z.string().nullable(),
  /** The exact link or file name the approver was shown. */
  shown: z.string().nullable(),
  note: z.string().nullable(),
});
export const approvalExportResponse = z.object({ organizationName: z.string(), rows: z.array(approvalExportRow) });

// ------------------------------------------------------------------- marketing accounts (Stage A: a list, no platform calls)
export const MARKETING_PLATFORMS = ['instagram', 'facebook', 'linkedin_profile', 'linkedin_company', 'other'] as const;
export type MarketingPlatform = (typeof MARKETING_PLATFORMS)[number];
export const marketingAccount = z.object({
  id: z.string(),
  platform: z.enum(MARKETING_PLATFORMS),
  name: z.string().nullable(),
  handle: z.string().nullable(),
  url: z.string().nullable(),
  manager: z.string().nullable(),
  note: z.string().nullable(),
  /** Always 'not_connected' in Stage A. Real connections come later, after the platform proof. */
  status: z.enum(['not_connected']),
  updatedAt: z.string(),
});
export type MarketingAccount = z.output<typeof marketingAccount>;
export const marketingAccountsResponse = z.object({ accounts: z.array(marketingAccount) });
/** POST /admin/marketing/accounts (add) and PUT /admin/marketing/accounts/:id (change). */
export const saveMarketingAccountRequest = z.object({
  platform: z.enum(MARKETING_PLATFORMS),
  name: optionalText(80),
  handle: optionalText(100),
  url: httpsLink,
  manager: optionalText(100),
  note: optionalText(1000),
}).refine((b) => b.platform !== 'other' || !!b.name, { message: 'Other needs a name', path: ['name'] });

// ------------------------------------------------------------------- Today's few (suggestions only, never automatic)
export const todaysFewItem = z.object({
  organizationId: z.string(), name: z.string(), contactName: z.string().nullable(), source: z.string().nullable(),
  fit: z.string().nullable(), tags: z.array(z.string()), importedAt: z.string().nullable(),
});
export type TodaysFewItem = z.output<typeof todaysFewItem>;
export const todaysFewResponse = z.object({ limit: z.number(), addedToday: z.number(), items: z.array(todaysFewItem) });
/** POST /admin/crm/todays-few/add : one click adds one person to New. force = past a column limit, after asking. */
export const addTodaysFewRequest = z.object({ organizationId: z.string().uuid(), force: z.boolean().optional() });

// ------------------------------------------------------------------- reports (owner only, CSV)
export const REPORT_NAMES = [
  'clients', 'pipeline', 'closed_deals', 'projects', 'invoices', 'contacts',
  'revenue_by_month', 'source_performance', 'quiet_leads', 'overdue_late',
] as const;
export type ReportName = (typeof REPORT_NAMES)[number];
/** GET /admin/reports/:name.csv?from=&to=&days= : dates are YYYY-MM-DD (US Eastern); days only for quiet_leads. */
export const reportQuery = z.object({
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  days: z.coerce.number().int().min(1).max(3650).optional(),
});
export const reportResult = z.object({
  columns: z.array(z.string()),
  rows: z.array(z.array(z.union([z.string(), z.number(), z.null()]))),
});

// ------------------------------------------------------------------- files (Phase 4)
export const fileFolder = z.enum(['from_client', 'from_owner', 'signed']);
export const fileRecord = z.object({
  id: z.string(),
  folder: fileFolder,
  name: z.string(),
  size: z.number(),
  contentType: z.string(),
  readOnly: z.boolean(),
  addedAt: z.string().nullable(),
  /** The project the file belongs to; none while the person is still a lead. */
  projectId: z.string().nullable().optional(),
  projectName: z.string().nullable().optional(),
  projectPhase: z.enum(['onboarding', 'project', 'closed']).nullable().optional(),
  /** Who uploaded it: a client's person or the owner. uploadedBy is the person's name for a client file. */
  uploadedByRole: z.enum(['client', 'owner']).optional(),
  uploadedBy: z.string().nullable().optional(),
  /** True when the person asking uploaded this file (for the owner's list: the owner did). */
  mine: z.boolean().nullable().optional(),
  /** What the file is for: the proposal or the signed agreement. Other files have none. */
  purpose: z.enum(['proposal', 'signed_agreement', 'invoice']).nullable().optional(),
  /** Files in a closed project are deleted 6 months after it closed; this is that date. */
  expiresAt: z.string().nullable().optional(),
  /** Set once the stored file has been deleted; the record stays, the download does not. */
  expiredAt: z.string().nullable().optional(),
});
export const filesResponse = z.object({ files: z.array(fileRecord) });
/** Ask to upload. The API checks name, size and type, then answers with a short-lived link. */
export const startUploadRequest = z.object({
  name: requiredText(200),
  size: z.number().int().positive().max(1024 * 1024 * 1024),
  /** Client: the document request item this file answers (optional). */
  itemId: id.optional(),
  /** Owner only: the From owner folder or Signed documents. */
  folder: z.enum(['from_owner', 'signed']).optional(),
  /** Owner only: the proposal (moves the deal to Proposal sent) or the signed agreement (ticks the agreement step). */
  purpose: z.enum(['proposal', 'signed_agreement', 'invoice']).optional(),
});
export const startUploadResponse = z.object({
  documentId: z.string(),
  uploadUrl: z.string(),
  contentType: z.string(),
  expiresInSeconds: z.number(),
});
export const proposalResponse = z.object({
  proposal: z.object({ id: z.string(), name: z.string(), addedAt: z.string().nullable() }).nullable(),
});
export const downloadResponse = z.object({ url: z.string(), expiresInSeconds: z.number() });
export const downloadLogResponse = z.object({
  downloads: z.array(z.object({ at: z.string(), name: z.string(), folder: fileFolder, by: z.string().nullable() })),
});

// ---------------------------------------------------------------- Automations (simple WHEN / THEN rules)

/** A timing key: one of the starter rows above, or "own_" plus letters and digits for a row the owner added. */
export const followUpKey = z.string().regex(/^[a-z0-9_]{1,40}$/);
export const AUTOMATION_TRIGGERS = ['lead_stage', 'call_booked', 'proposal_sent', 'step_done', 'deliverable_approved', 'project_closed', 'invoice_sent', 'invoice_paid', 'call_cancelled', 'call_missed', 'deal_quiet'] as const;
export const AUTOMATION_ACTIONS = ['send_email', 'create_task', 'notify_owner'] as const;
export const AUTOMATION_STAGES = ['to_contact', 'contacted', 'meeting_scheduled', 'in_conversation', 'proposal_sent', 'won', 'nurture', 'lost'] as const;

export const automationRule = z.object({
  id,
  name: z.string(),
  enabled: z.boolean(),
  trigger: z.enum(AUTOMATION_TRIGGERS),
  triggerStage: z.enum(AUTOMATION_STAGES).nullable(),
  waitDays: z.number().int(),
  condLifecycle: z.enum(['lead', 'client']).nullable(),
  condStage: z.enum(AUTOMATION_STAGES).nullable(),
  condSource: z.string().nullable(),
  condTag: z.string().nullable(),
  action: z.enum(AUTOMATION_ACTIONS),
  templateId: id.nullable(),
  templateName: z.string().nullable(),
  taskTitle: z.string().nullable(),
  /** The row of Settings > Follow-up timing this rule follows (its wait is edited there), or null. */
  timingKey: z.string().nullable(),
  lastRunAt: timestamp.nullable(),
});
export const automationTemplate = z.object({ id, name: z.string(), subject: z.string(), body: z.string(), usedBy: z.number().int() });
export const automationLogRow = z.object({
  id: z.number().int(),
  ruleName: z.string(),
  organizationId: id,
  contact: z.string(),
  trigger: z.string(),
  action: z.string(),
  result: z.enum(['sent', 'task_created', 'owner_notified', 'skipped', 'failed']),
  reason: z.string().nullable(),
  at: timestamp,
});
/** GET /admin/automations: the whole screen in one answer (rules, templates, the last 100 log rows). */
export const automationsResponse = z.object({
  paused: z.boolean(),
  /** How many days Lost cards stay on the pipeline board. */
  lostKeepDays: z.number().int(),
  rules: z.array(automationRule),
  templates: z.array(automationTemplate),
  log: z.array(automationLogRow),
});
const optionalChoice = <T extends readonly [string, ...string[]]>(values: T) => z.enum(values).nullish().transform((v) => v ?? null);
const optionalWord = (max: number) => z.string().trim().max(max).nullish().transform((v) => (v ? v : null));
/** POST /admin/automations/rules and PUT /admin/automations/rules/:id (owner). A new rule starts Off. */
export const saveAutomationRuleRequest = z
  .object({
    name: requiredText(120),
    trigger: z.enum(AUTOMATION_TRIGGERS),
    triggerStage: optionalChoice(AUTOMATION_STAGES),
    waitDays: z.number().int().min(0).max(60).default(0),
    condLifecycle: optionalChoice(['lead', 'client']),
    condStage: optionalChoice(AUTOMATION_STAGES),
    condSource: optionalWord(60),
    condTag: optionalWord(60),
    action: z.enum(AUTOMATION_ACTIONS),
    templateId: id.nullish().transform((v) => v ?? null),
    taskTitle: optionalWord(200),
    /** A row of the follow-up timing list: the rule follows its days. Null: the rule keeps its own waitDays. */
    timingKey: followUpKey.nullish().transform((v) => v ?? null),
  })
  .superRefine((b, ctx) => {
    if ((b.trigger === 'lead_stage' || b.trigger === 'deal_quiet') !== (b.triggerStage !== null)) ctx.addIssue({ code: 'custom', path: ['triggerStage'], message: 'a stage goes with "a lead moves to a stage" and "a deal goes quiet" only' });
    if (b.action === 'send_email' && !b.templateId) ctx.addIssue({ code: 'custom', path: ['templateId'], message: 'pick an email' });
    if (b.action === 'create_task' && !b.taskTitle) ctx.addIssue({ code: 'custom', path: ['taskTitle'], message: 'say what the task is' });
  });
export const setAutomationEnabledRequest = z.object({ enabled: z.boolean() });
export const setAutomationsPausedRequest = z.object({ paused: z.boolean() });
/** POST /admin/automations/lost-keep-days (owner): 1 to 365 days. */
export const setLostKeepDaysRequest = z.object({ days: z.number().int().min(1).max(365) });
/** POST /admin/crm/contacts/:id/rfp (owner): turn the RFP label on or off. */
export const setRfpRequest = z.object({ value: z.boolean() });
export const setRfpResponse = z.object({ isRfp: z.boolean() });
/** POST /admin/automations/templates and PUT /admin/automations/templates/:id (owner). */
export const saveAutomationTemplateRequest = z.object({ name: requiredText(120), subject: requiredText(200), body: requiredText(4000) });
/** POST /admin/clients/:id/do-not-contact (owner). */
export const setDoNotContactRequest = z.object({ value: z.boolean() });
export const doNotContactResponse = z.object({ doNotContact: z.boolean() });

// ---------------------------------------------------------------- Follow-up timing (Settings, and the contact card)

export const FOLLOW_UP_KEYS = ['call_thankyou', 'proposal_checkin', 'call_rebook', 'quiet_qualified', 'quiet_proposal', 'quiet_lead', 'review_request', 'referral_ask'] as const;
export const followUpTiming = z.object({
  key: followUpKey,
  label: z.string(),
  what: z.string(),
  days: z.number().int(),
  factoryDays: z.number().int(),
  /** False for the "quiet" rows: a rule cannot pick them as its wait. */
  forRules: z.boolean(),
  /** True for a row the owner added: only these can be deleted, and only when no rule uses them. */
  custom: z.boolean(),
  rules: z.array(z.object({ id, name: z.string(), enabled: z.boolean() })),
});
export const followUpOverride = z.object({
  organizationId: id,
  contact: z.string(),
  key: followUpKey,
  label: z.string(),
  /** null means no follow-up of this kind for this contact. */
  days: z.number().int().nullable(),
  defaultDays: z.number().int(),
  setAt: timestamp,
});
/** GET /admin/follow-up-timing (staff read): the defaults and every contact's own numbers. */
export const followUpScreenResponse = z.object({ timings: z.array(followUpTiming), overrides: z.array(followUpOverride) });
/** PUT /admin/follow-up-timing/:key (owner). */
/** POST /admin/follow-up-timing (owner): a new timing. Its number is also its recommended number. */
export const addFollowUpTimingRequest = z.object({ label: requiredText(120), days: z.number().int().min(0).max(60) });
export const setFollowUpDefaultRequest = z.object({ days: z.number().int().min(0).max(60) });
/** One moment on a contact's page. custom is true when the contact has its own number (days null with none true: no follow-up). */
export const contactFollowUpCard = z.object({
  moments: z.array(
    z.object({
      key: followUpKey,
      label: z.string(),
      what: z.string(),
      defaultDays: z.number().int(),
      custom: z.boolean(),
      days: z.number().int().nullable(),
      none: z.boolean(),
    }),
  ),
});
/** PUT /admin/clients/:id/follow-up/:key (owner): their own number, or none. */
export const setContactFollowUpRequest = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('custom'), days: z.number().int().min(0).max(60) }),
  z.object({ mode: z.literal('none') }),
]);
export const callMissedResponse = z.object({ ok: z.literal(true) });
