// Shared route helpers: parse requests with the contract, check responses
// against it, and turn known refusals into clear answers.

import type { Context } from 'hono';
import type { z } from 'zod';
import type { AppEnv } from '../app';
import * as api from '../contract';
import { DbError } from './db';
import { checked, ContractError, InvalidInput, parse } from './validate';

export type Ctx = Context<AppEnv>;

/** HTTP status for each known database refusal; anything else is 400. */
const STATUS: Record<string, 400 | 403 | 404 | 409> = {
  comments_off: 409,
  not_found: 404,
  already_exists: 409,
  not_a_client: 409,
  client_archived: 409,
  project_open: 409,
  already_closed: 409,
  same_organization: 409,
  has_portal_access: 409,
  name_mismatch: 409,
  not_yours: 403,
  not_owner: 403,
  forbidden: 403,
  email_in_use: 409,
  people_limit: 409,
  calendar_limit: 409,
  calendar_exists: 409,
  feed_unreachable: 400,
  feed_invalid: 400,
  limit_below_active: 409,
  is_approver: 409,
  portal_email: 409,
  already_staff: 409,
  step_not_open: 409,
  step_locked: 409,
  steps_open: 409,
  wrong_phase: 409,
  client_closed: 409,
  already_active: 409,
  not_a_lead: 409,
  link_exists: 409,
  channel_exists: 409,
  final_exists: 409,
  already_approved: 409,
  not_your_turn: 409,
  deliverable_locked: 409,
  has_rounds: 409,
  file_in_use: 409,
  link_not_allowed: 400,
  not_approver: 403,
  round_closed: 409,
  comment_required: 400,
  invoice_locked: 409,
  already_undone: 409,
  undo_expired: 409,
  too_many_rows: 400,
  invoice_needs_link: 400,
  cr_approved: 409,
  cr_not_approved: 409,
  impact_note_required: 400,
  template_in_use: 409,
};

/** Turn known refusals into clear answers; anything else is a 500 (logged without data). */
export function handle(fn: (c: Ctx) => Promise<Response>) {
  return async (c: Ctx) => {
    try {
      return await fn(c);
    } catch (err) {
      if (err instanceof InvalidInput) return c.json({ error: 'invalid_input', field: err.field }, 400);
      if (err instanceof DbError) return c.json({ error: err.reason }, STATUS[err.reason] ?? 400);
      if (err instanceof ContractError) {
        // Field path only, never the data.
        console.error('response contract:', c.req.routePath, err.field);
        return c.json({ error: 'server_error' }, 500);
      }
      throw err;
    }
  };
}

/** Parse the JSON body with a contract schema. A missing or broken body counts as invalid. */
export const body = async <S extends z.ZodType>(c: Ctx, schema: S): Promise<z.output<S>> =>
  parse(schema, await c.req.json().catch(() => null));
/** Parse the :id in the path. */
export const pathId = (c: Ctx) => parse(api.id, c.req.param('id'), 'id');
/** Send a response after checking it against its contract schema. */
export const send = <S extends z.ZodType>(c: Ctx, schema: S, data: unknown, status: 200 | 201 = 200) =>
  c.json(checked(schema, data) as object, status);
export const nowIso = (c: Ctx) => c.get('deps').now().toISOString();
