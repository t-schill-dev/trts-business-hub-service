import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// Launch checks that need no database (Phase 8, code only): the placeholder search and the wording rules,
// run over everything a client or the owner could read: email wording, error text, and the migrations
// that seed default content.
const root = new URL('..', import.meta.url).pathname;
const walk = (dir: string, out: string[] = []): string[] => {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else out.push(p);
  }
  return out;
};
const files = [...walk(join(root, 'src')), ...walk(join(root, 'supabase/migrations'))].filter((f) => /\.(ts|sql)$/.test(f));
const read = (f: string) => readFileSync(f, 'utf8');

describe('launch checks', () => {
  it('finds the files it is meant to search', () => {
    expect(files.length).toBeGreaterThan(60);
  });

  it('has no placeholder text left in emails, errors or default content', () => {
    const banned = [/lorem ipsum/i, /\bTODO\b/, /\bFIXME\b/, /\bTBD\b/, /your name here/i, /replace me/i, /change me/i, /xxx@/i, /\bfoo@/i];
    for (const f of files) {
      const text = read(f);
      for (const b of banned) expect(`${f}: ${b.test(text)}`).toBe(`${f}: false`);
    }
  });

  it('uses no em dash anywhere a person could read it', () => {
    for (const f of files) expect(`${f}: ${read(f).includes('—')}`).toBe(`${f}: false`);
  });

  it('never calls a client\'s request "rejected" in client-facing wording', () => {
    for (const f of files.filter((x) => x.includes('/emails/'))) expect(`${f}: ${/reject/i.test(read(f))}`).toBe(`${f}: false`);
  });

  it('email wording never promises to copy what was written', () => {
    for (const f of files.filter((x) => x.includes('/emails/') && x.endsWith('.copy.ts'))) {
      expect(`${f}: ${/\{(comment|body|note|text|message)\}/i.test(read(f))}`).toBe(`${f}: false`);
    }
  });
});
