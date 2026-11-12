import { describe, expect, it } from 'vitest';
import * as api from '../src/contract';
import { checked, ContractError, InvalidInput, parse } from '../src/lib/validate';
import { setup } from './helpers';
import type { Db } from '../src/lib/db';

const step = { type: 'info', title: ' Welcome ' };
const wizard = {
  organization: { name: 'Harbor' },
  project: { name: 'Course' },
  contacts: [{ displayName: 'Dana', email: ' Dana@Harbor.example ' }],
  approverIndex: 0,
  steps: [step],
};

const refused = (schema: Parameters<typeof parse>[0], value: unknown) => {
  try {
    parse(schema, value);
  } catch (e) {
    if (e instanceof InvalidInput) return e.field;
    throw e;
  }
  return null;
};

describe('request contract', () => {
  it('fills defaults, trims and lower-cases', () => {
    const b = parse(api.createClientRequest, wizard);
    expect(b.organization.peopleLimit).toBe(3);
    expect(b.contacts[0]!.email).toBe('dana@harbor.example');
    expect(b.steps[0]).toEqual({ type: 'info', forWhom: 'client_team', title: 'Welcome', body: '', link: null, linkSlot: null });
    expect(b.send).toBe(false);
    expect(b.links).toEqual({});
  });

  it('names the refused field the way the web app expects', () => {
    expect(refused(api.createClientRequest, null)).toBe('body');
    expect(refused(api.createClientRequest, { ...wizard, contacts: [{ displayName: 'D', email: 'nope' }] })).toBe('contacts[0].email');
    expect(refused(api.createClientRequest, { ...wizard, steps: [{ ...step, link: 'http://x.example' }] })).toBe('steps[0].link');
    expect(refused(api.createClientRequest, { ...wizard, links: { kickoff: 'https://u:p@x.example' } })).toBe('links.kickoff');
    expect(refused(api.createClientRequest, { ...wizard, approverIndex: 1 })).toBe('approverIndex');
    expect(refused(api.createClientRequest, { ...wizard, contacts: [wizard.contacts[0], { displayName: 'X', email: 'dana@harbor.example' }] })).toBe('contacts');
  });

  it('refuses wrong types instead of guessing', () => {
    expect(refused(api.createClientRequest, { ...wizard, send: 'yes' })).toBe('send');
    expect(refused(api.createClientRequest, { ...wizard, organization: { name: 'H', peopleLimit: '3' } })).toBe('organization.peopleLimit');
    expect(refused(api.setPeopleLimitRequest, { peopleLimit: 51, totpCode: '123456' })).toBe('peopleLimit');
    expect(refused(api.removePersonRequest, { totpCode: '12345' })).toBe('totpCode');
    expect(refused(api.saveDefaultStepsRequest, { items: Array.from({ length: api.MAX_STEPS + 1 }, () => step) })).toBe('items');
  });

  it('drops fields the contract does not list', () => {
    const b = parse(api.noteRequest, { body: 'hi', adminId: 'someone-else' });
    expect(b).toEqual({ body: 'hi' });
  });
});

describe('response contract', () => {
  it('drops fields the contract does not list, so nothing extra reaches the browser', () => {
    expect(checked(api.addNoteResponse, { noteId: 'n1', secret: 'x' })).toEqual({ noteId: 'n1' });
  });

  it('a response that does not match is a server error, logged by field only', async () => {
    expect(() => checked(api.okResponse, { ok: 'yes' })).toThrow(ContractError);
    const db: Db = { rpc: async () => [{ id: 'o1', name: 'Harbor' }] as never };
    const ctx = setup({ db });
    const ADMIN_ID = '00000000-0000-4000-8000-000000000001';
    ctx.directory.admins.push({ id: ADMIN_ID, authUserId: 'user-owner@trts.example', email: 'owner@trts.example' });
    const res = await ctx.call('/api/admin/clients', { headers: { Cookie: 'trts_session=tok:user-owner@trts.example:aal2' } });
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'server_error' });
  });
});
