// Input checks for admin endpoints. Every value is checked here (types,
// lengths, allowed values) before anything reaches the database (plan B5).
// The database repeats the important ones as constraints.

export class InvalidInput extends Error {
  constructor(public readonly field: string) {
    super(`invalid ${field}`);
    this.name = 'InvalidInput';
  }
}

export const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,255}$/;
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const STEP_TYPES = ['upload_request', 'external_link', 'acknowledge', 'approval', 'info'] as const;
export const FOR_WHOM = ['client_team', 'approver', 'owner'] as const;
export const LINK_SLOTS = ['agreement', 'deposit_invoice', 'kickoff'] as const;

export const MAX_CONTACTS = 20;
export const MAX_STEPS = 40;

type Obj = Record<string, unknown>;

export function obj(v: unknown, field = 'body'): Obj {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new InvalidInput(field);
  return v as Obj;
}

export function text(v: unknown, field: string, max: number, opts: { required?: boolean } = {}): string {
  if (v === undefined || v === null) {
    if (opts.required) throw new InvalidInput(field);
    return '';
  }
  if (typeof v !== 'string') throw new InvalidInput(field);
  const t = v.trim();
  if (t.length > max) throw new InvalidInput(field);
  if (opts.required && t.length === 0) throw new InvalidInput(field);
  return t;
}

export function email(v: unknown, field = 'email'): string {
  const e = text(v, field, 320, { required: true }).toLowerCase();
  if (!EMAIL.test(e)) throw new InvalidInput(field);
  return e;
}

export function uuid(v: unknown, field: string): string {
  if (typeof v !== 'string' || !UUID.test(v)) throw new InvalidInput(field);
  return v.toLowerCase();
}

export function int(v: unknown, field: string, min: number, max: number): number {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) throw new InvalidInput(field);
  return v;
}

/** Only https links (PandaDoc, invoice, Cal.com). Empty means "no link yet". */
export function httpsLink(v: unknown, field: string): string | null {
  const t = text(v, field, 2000);
  if (!t) return null;
  let u: URL;
  try {
    u = new URL(t);
  } catch {
    throw new InvalidInput(field);
  }
  if (u.protocol !== 'https:' || u.username || u.password) throw new InvalidInput(field);
  return u.toString();
}

function oneOf<T extends string>(v: unknown, list: readonly T[], field: string): T {
  if (typeof v !== 'string' || !(list as readonly string[]).includes(v)) throw new InvalidInput(field);
  return v as T;
}

export interface StepInput {
  type: (typeof STEP_TYPES)[number];
  forWhom: (typeof FOR_WHOM)[number];
  title: string;
  body: string;
  link: string | null;
  linkSlot: (typeof LINK_SLOTS)[number] | null;
}

export function steps(v: unknown, field = 'steps'): StepInput[] {
  if (!Array.isArray(v) || v.length === 0 || v.length > MAX_STEPS) throw new InvalidInput(field);
  return v.map((raw, i) => {
    const s = obj(raw, `${field}[${i}]`);
    return {
      type: oneOf(s.type, STEP_TYPES, `${field}[${i}].type`),
      forWhom: oneOf(s.forWhom ?? 'client_team', FOR_WHOM, `${field}[${i}].forWhom`),
      title: text(s.title, `${field}[${i}].title`, 200, { required: true }),
      body: text(s.body, `${field}[${i}].body`, 4000),
      link: httpsLink(s.link, `${field}[${i}].link`),
      linkSlot:
        s.linkSlot === undefined || s.linkSlot === null
          ? null
          : oneOf(s.linkSlot, LINK_SLOTS, `${field}[${i}].linkSlot`),
    };
  });
}

export function totpCode(v: unknown): string {
  if (typeof v !== 'string' || !/^\d{6}$/.test(v.trim())) throw new InvalidInput('totpCode');
  return v.trim();
}
