import { Hono } from 'hono';
import type { AppEnv } from '../app';
import { requireClient } from '../middleware';
import { body, handle, nowIso, pathId, send, type Ctx } from '../lib/http';
import * as api from '../contract';

// Client screens (Phase 3): Home, Getting started, and
// noting that an external link was opened. The person comes from the session
// check (database record); the database functions then check that the step
// belongs to that person's own organization. Admins get 403 here.

export const clientStepsRoutes = new Hono<AppEnv>();
// Listed paths only: this group shares /me with GET /me, which admins use too.
clientStepsRoutes.use('/overview', requireClient);
clientStepsRoutes.use('/steps', requireClient);
clientStepsRoutes.use('/steps/*', requireClient);

const personId = (c: Ctx) => c.get('person')!.id;

clientStepsRoutes.get(
  '/overview',
  handle(async (c) => {
    const { db, site } = c.get('deps');
    const r = await db.rpc<Record<string, unknown>>('client_overview', { personId: personId(c) });
    return send(c, api.overviewResponse, {
      nextStep: null,
      approverStep: null,
      stepsDone: 0,
      stepsTotal: 0,
      waitingOnYou: [],
      waitingOnApprover: [],
      waitingOnOwner: [],
      ...r,
      contact: { name: site.ownerName, title: site.ownerTitle, email: site.contactEmail },
    });
  }),
);

clientStepsRoutes.get(
  '/steps',
  handle(async (c) => {
    const r = await c.get('deps').db.rpc('client_steps', { personId: personId(c) });
    return send(c, api.clientStepsResponse, r);
  }),
);

/** The comment thread on a step (empty and disabled when the owner has it off). */
clientStepsRoutes.get(
  '/steps/:id/comments',
  handle(async (c) => {
    const stepId = pathId(c);
    const r = await c.get('deps').db.rpc('client_list_comments', { personId: personId(c), stepId });
    return send(c, api.commentsResponse, r);
  }),
);

clientStepsRoutes.post(
  '/steps/:id/comments',
  handle(async (c) => {
    const stepId = pathId(c);
    const { body: text } = await body(c, api.addCommentRequest);
    const db = c.get('deps').db;
    await db.rpc('client_add_comment', { personId: personId(c), stepId, body: text, now: nowIso(c) });
    const r = await db.rpc('client_list_comments', { personId: personId(c), stepId });
    return send(c, api.commentsResponse, r, 201);
  }),
);

/** The client opened the step's link (it opens in a new tab); the step then reads "Waiting on the owner". */
clientStepsRoutes.post(
  '/steps/:id/opened',
  handle(async (c) => {
    const stepId = pathId(c);
    await body(c, api.emptyRequest);
    await c.get('deps').db.rpc('client_open_step', { personId: personId(c), stepId, now: nowIso(c) });
    return send(c, api.okResponse, { ok: true });
  }),
);
