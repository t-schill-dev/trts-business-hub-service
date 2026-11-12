import { Hono, type Context } from 'hono';
import type { AppEnv } from '../app';
import { requireAal2, requireAdmin } from '../middleware';
import { setSessionCookies } from '../lib/cookies';
import { DbError } from '../lib/db';
import * as v from '../lib/validate';

// Admin console (Phase 2): clients, Add client wizard, invitations, people,
// approver, people limit, private notes, default onboarding steps.
// Every route: signed-in admin AND authenticator step done (aal2), checked
// before anything else. Clients get 403 whatever they try.

export const adminConsoleRoutes = new Hono<AppEnv>();
adminConsoleRoutes.use('/clients/*', requireAdmin, requireAal2);
adminConsoleRoutes.use('/clients', requireAdmin, requireAal2);
adminConsoleRoutes.use('/people/*', requireAdmin, requireAal2);
adminConsoleRoutes.use('/projects/*', requireAdmin, requireAal2);
adminConsoleRoutes.use('/notes/*', requireAdmin, requireAal2);
adminConsoleRoutes.use('/templates/*', requireAdmin, requireAal2);

type Ctx = Context<AppEnv>;

/** Wait between two invitations to the same person (stops accidental double sends). */
export const RESEND_WAIT_MS = 60_000;

const STATUS: Record<string, 400 | 404 | 409> = {
  not_found: 404,
  email_in_use: 409,
  people_limit: 409,
  limit_below_active: 409,
  is_approver: 409,
};

/** Turn known refusals into clear answers; anything else is a 500 (logged without data). */
function handle(fn: (c: Ctx) => Promise<Response>) {
  return async (c: Ctx) => {
    try {
      return await fn(c);
    } catch (err) {
      if (err instanceof v.InvalidInput) return c.json({ error: 'invalid_input', field: err.field }, 400);
      if (err instanceof DbError) return c.json({ error: err.reason }, STATUS[err.reason] ?? 400);
      throw err;
    }
  };
}

const body = async (c: Ctx) => v.obj(await c.req.json().catch(() => null));
const adminId = (c: Ctx) => c.get('admin')!.id;
const nowIso = (c: Ctx) => c.get('deps').now().toISOString();

/**
 * Sensitive actions (remove person, change approver, change people limit) ask
 * for the authenticator code again (plan section 7, R8). A correct code also
 * renews the session.
 */
async function confirmAuthenticator(c: Ctx, code: string): Promise<boolean> {
  const { auth } = c.get('deps');
  const token = c.get('accessToken');
  const factor = await auth.getVerifiedTotpFactor(token);
  if (!factor) return false;
  const tokens = await auth.verifyTotp(token, factor, code);
  if (!tokens) return false;
  setSessionCookies(c, tokens.accessToken, tokens.refreshToken);
  c.set('accessToken', tokens.accessToken);
  return true;
}

interface InviteTarget {
  personId: string;
  organizationId: string;
  email: string;
  displayName: string;
  organizationName: string;
  invitedAt: string | null;
  lastInvitedAt: string | null;
}

type InviteResult = { personId: string; result: 'sent' | 'too_soon' | 'failed' };

/**
 * For each person: create their sign-in account (no self sign-up), send the
 * welcome email, then open sign-in for them. A person counts as invited only
 * once the email went out.
 */
async function invite(c: Ctx, targets: InviteTarget[]): Promise<InviteResult[]> {
  const { auth, mailer, db, now } = c.get('deps');
  if (!mailer) throw new DbError('email_not_configured');
  const results: InviteResult[] = [];
  for (const t of targets) {
    const last = t.lastInvitedAt ? new Date(t.lastInvitedAt).getTime() : 0;
    if (last && now().getTime() - last < RESEND_WAIT_MS) {
      results.push({ personId: t.personId, result: 'too_soon' });
      continue;
    }
    try {
      await auth.ensureUser(t.email);
      await mailer.sendWelcome({
        to: t.email,
        displayName: t.displayName,
        organizationName: t.organizationName,
        idempotencyKey: `invite-${t.personId}-${Math.floor(now().getTime() / RESEND_WAIT_MS)}`,
      });
      await db.rpc('admin_mark_invited', { adminId: adminId(c), personId: t.personId, now: nowIso(c) });
      results.push({ personId: t.personId, result: 'sent' });
    } catch (err) {
      console.error('invitation failed:', err instanceof Error ? err.message.replace(/\S+@\S+/g, '<email>') : 'unknown');
      results.push({ personId: t.personId, result: 'failed' });
    }
  }
  return results;
}

// ------------------------------------------------------------------ clients

adminConsoleRoutes.get(
  '/clients',
  handle(async (c) => {
    const clients = await c.get('deps').db.rpc('admin_list_clients', { now: nowIso(c) });
    return c.json({ clients });
  }),
);

adminConsoleRoutes.get(
  '/clients/:id',
  handle(async (c) => {
    const organizationId = v.uuid(c.req.param('id'), 'id');
    const client = await c.get('deps').db.rpc('admin_get_client', { organizationId, now: nowIso(c) });
    if (!client) return c.json({ error: 'not_found' }, 404);
    return c.json(client);
  }),
);

/** Add client wizard. Saves a draft; with send: true also sends the invitations. */
adminConsoleRoutes.post(
  '/clients',
  handle(async (c) => {
    const b = await body(c);
    const org = v.obj(b.organization, 'organization');
    const project = v.obj(b.project, 'project');
    const peopleLimit = org.peopleLimit === undefined ? 3 : v.int(org.peopleLimit, 'organization.peopleLimit', 1, 50);
    const name = v.text(org.name, 'organization.name', 200, { required: true });
    const projectName = v.text(project.name, 'project.name', 200, { required: true });

    if (!Array.isArray(b.contacts) || b.contacts.length === 0 || b.contacts.length > v.MAX_CONTACTS) {
      throw new v.InvalidInput('contacts');
    }
    const contacts = b.contacts.map((raw, i) => {
      const ct = v.obj(raw, `contacts[${i}]`);
      return {
        displayName: v.text(ct.displayName, `contacts[${i}].displayName`, 120, { required: true }),
        email: v.email(ct.email, `contacts[${i}].email`),
      };
    });
    if (new Set(contacts.map((x) => x.email)).size !== contacts.length) throw new v.InvalidInput('contacts');
    if (contacts.length > peopleLimit) return c.json({ error: 'people_limit' }, 409);
    const approverIndex = v.int(b.approverIndex, 'approverIndex', 0, contacts.length - 1);

    const links = b.links === undefined ? {} : v.obj(b.links, 'links');
    const slotLinks: Record<string, string | null> = {};
    for (const slot of v.LINK_SLOTS) slotLinks[slot] = v.httpsLink(links[slot], `links.${slot}`);
    const steps = v.steps(b.steps).map((s) => ({
      ...s,
      link: s.link ?? (s.linkSlot ? slotLinks[s.linkSlot] ?? null : null),
    }));
    const send = b.send === true;

    const { db, mailer } = c.get('deps');
    const created = await db.rpc<{ organizationId: string; projectId: string }>('admin_create_client', {
      adminId: adminId(c),
      organization: { name, peopleLimit },
      project: { name: projectName },
      contacts,
      approverIndex,
      steps,
    });

    if (!send) return c.json({ ...created, status: 'draft' }, 201);
    if (!mailer) return c.json({ ...created, status: 'draft', invitationError: 'email_not_configured' }, 201);
    const targets = await db.rpc<InviteTarget[]>('admin_invite_targets', { organizationId: created.organizationId });
    const invitations = await invite(c, targets);
    return c.json({ ...created, status: 'active', invitations }, 201);
  }),
);

adminConsoleRoutes.patch(
  '/clients/:id',
  handle(async (c) => {
    const organizationId = v.uuid(c.req.param('id'), 'id');
    const b = await body(c);
    const name = v.text(b.name, 'name', 200, { required: true });
    await c.get('deps').db.rpc('admin_update_client', { adminId: adminId(c), organizationId, name });
    return c.json({ ok: true });
  }),
);

/** Send the invitations a draft client has not had yet. */
adminConsoleRoutes.post(
  '/clients/:id/invitations',
  handle(async (c) => {
    const organizationId = v.uuid(c.req.param('id'), 'id');
    if (!c.get('deps').mailer) return c.json({ error: 'email_not_configured' }, 503);
    const targets = await c.get('deps').db.rpc<InviteTarget[]>('admin_invite_targets', { organizationId });
    return c.json({ invitations: await invite(c, targets) });
  }),
);

adminConsoleRoutes.post(
  '/clients/:id/people',
  handle(async (c) => {
    const organizationId = v.uuid(c.req.param('id'), 'id');
    const b = await body(c);
    const displayName = v.text(b.displayName, 'displayName', 120, { required: true });
    const emailAddr = v.email(b.email);
    const { db, mailer } = c.get('deps');
    const { personId } = await db.rpc<{ personId: string }>('admin_add_person', {
      adminId: adminId(c),
      organizationId,
      displayName,
      email: emailAddr,
    });
    if (b.sendInvitation !== true) return c.json({ personId }, 201);
    if (!mailer) return c.json({ personId, invitationError: 'email_not_configured' }, 201);
    const targets = await db.rpc<InviteTarget[]>('admin_invite_targets', { personId });
    const [invitation] = await invite(c, targets);
    return c.json({ personId, invitation }, 201);
  }),
);

adminConsoleRoutes.post(
  '/clients/:id/people-limit',
  handle(async (c) => {
    const organizationId = v.uuid(c.req.param('id'), 'id');
    const b = await body(c);
    const peopleLimit = v.int(b.peopleLimit, 'peopleLimit', 1, 50);
    const code = v.totpCode(b.totpCode);
    if (!(await confirmAuthenticator(c, code))) return c.json({ error: 'authenticator_code_wrong' }, 401);
    await c.get('deps').db.rpc('admin_set_people_limit', { adminId: adminId(c), organizationId, peopleLimit });
    return c.json({ ok: true });
  }),
);

// ------------------------------------------------------------------- people

/** Send the welcome email again (at most once a minute per person). */
adminConsoleRoutes.post(
  '/people/:id/invitation',
  handle(async (c) => {
    const personId = v.uuid(c.req.param('id'), 'id');
    if (!c.get('deps').mailer) return c.json({ error: 'email_not_configured' }, 503);
    const targets = await c.get('deps').db.rpc<InviteTarget[]>('admin_invite_targets', { personId });
    if (targets.length === 0) return c.json({ error: 'not_found' }, 404);
    const [invitation] = await invite(c, targets);
    if (invitation!.result === 'too_soon') return c.json({ error: 'too_soon' }, 429);
    if (invitation!.result === 'failed') return c.json({ error: 'email_failed' }, 502);
    return c.json({ invitation });
  }),
);

/** Remove access: takes effect on the person's next request, and their sessions are ended. */
adminConsoleRoutes.post(
  '/people/:id/remove',
  handle(async (c) => {
    const personId = v.uuid(c.req.param('id'), 'id');
    const b = await body(c);
    const code = v.totpCode(b.totpCode);
    if (!(await confirmAuthenticator(c, code))) return c.json({ error: 'authenticator_code_wrong' }, 401);
    const { db, auth } = c.get('deps');
    const { authUserId } = await db.rpc<{ authUserId: string | null }>('admin_remove_person', {
      adminId: adminId(c),
      personId,
    });
    let signedOut = true;
    if (authUserId) {
      try {
        await auth.signOutEverywhere(authUserId);
      } catch {
        // Access is already gone (active = false is checked on every request).
        signedOut = false;
      }
    }
    return c.json({ ok: true, signedOut });
  }),
);

// ----------------------------------------------------------------- projects

adminConsoleRoutes.post(
  '/projects/:id/approver',
  handle(async (c) => {
    const projectId = v.uuid(c.req.param('id'), 'id');
    const b = await body(c);
    const personId = v.uuid(b.personId, 'personId');
    const code = v.totpCode(b.totpCode);
    if (!(await confirmAuthenticator(c, code))) return c.json({ error: 'authenticator_code_wrong' }, 401);
    await c.get('deps').db.rpc('admin_set_approver', { adminId: adminId(c), projectId, personId });
    return c.json({ ok: true });
  }),
);

// -------------------------------------------------------------------- notes

adminConsoleRoutes.post(
  '/clients/:id/notes',
  handle(async (c) => {
    const organizationId = v.uuid(c.req.param('id'), 'id');
    const b = await body(c);
    const text = v.text(b.body, 'body', 10000, { required: true });
    const r = await c.get('deps').db.rpc('admin_add_note', { adminId: adminId(c), organizationId, body: text });
    return c.json(r, 201);
  }),
);

adminConsoleRoutes.patch(
  '/notes/:id',
  handle(async (c) => {
    const noteId = v.uuid(c.req.param('id'), 'id');
    const b = await body(c);
    const text = v.text(b.body, 'body', 10000, { required: true });
    await c.get('deps').db.rpc('admin_update_note', { adminId: adminId(c), noteId, body: text });
    return c.json({ ok: true });
  }),
);

adminConsoleRoutes.delete(
  '/notes/:id',
  handle(async (c) => {
    const noteId = v.uuid(c.req.param('id'), 'id');
    await c.get('deps').db.rpc('admin_delete_note', { adminId: adminId(c), noteId });
    return c.json({ ok: true });
  }),
);

// ---------------------------------------------------------------- templates

adminConsoleRoutes.get(
  '/templates/default',
  handle(async (c) => {
    const t = await c.get('deps').db.rpc('admin_get_default_template', { stage: 'onboarding' });
    if (!t) return c.json({ error: 'not_found' }, 404);
    return c.json(t);
  }),
);

adminConsoleRoutes.put(
  '/templates/default',
  handle(async (c) => {
    const b = await body(c);
    const items = v.steps(b.items, 'items');
    await c.get('deps').db.rpc('admin_save_default_template', { adminId: adminId(c), stage: 'onboarding', items });
    return c.json({ ok: true });
  }),
);
