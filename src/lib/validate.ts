// Request and response checks built on the shared contract (src/contract).
// Every request body is parsed here before anything reaches the database
// (plan B5); the database repeats the important checks as constraints. Every
// response is checked against its schema before it leaves the API.

import type { z } from 'zod';
import { fieldName } from '../contract';

export class InvalidInput extends Error {
  constructor(public readonly field: string) {
    super(`invalid ${field}`);
    this.name = 'InvalidInput';
  }
}

/** A response did not match the contract: a bug on our side, answered as a 500. */
export class ContractError extends Error {
  constructor(public readonly field: string) {
    super(`response does not match the contract at ${field}`);
    this.name = 'ContractError';
  }
}

/** Parse a request value; the first refused field is reported as invalid_input. */
export function parse<S extends z.ZodType>(schema: S, value: unknown, prefix?: string): z.output<S> {
  const r = schema.safeParse(value);
  if (r.success) return r.data;
  const path = r.error.issues[0]?.path ?? [];
  throw new InvalidInput(prefix ? fieldName([prefix, ...path]) : fieldName(path));
}

/** Check a response against its schema. Unknown fields are dropped. */
export function checked<S extends z.ZodType>(schema: S, value: unknown): z.output<S> {
  const r = schema.safeParse(value);
  if (r.success) return r.data;
  throw new ContractError(fieldName(r.error.issues[0]?.path ?? []));
}
