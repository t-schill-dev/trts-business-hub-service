import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
// @ts-expect-error plain .mjs script
import { compareMigrations, listFiles, numberOf, report } from '../scripts/migration-status.mjs';
import { MIGRATIONS } from './pgDb';

describe('migration status script', () => {
  const files = ['0001_a.sql', '0002_b.sql', '0003_c.sql'];
  it('reads the number from a file name or a version', () => {
    expect(numberOf('0057_today_owner_steps.sql')).toBe('0057');
    expect(numberOf(' 0058 ')).toBe('0058');
    expect(numberOf('20261205120000')).toBeNull();
  });
  it('says level when every file is applied and nothing else', () => {
    const r = compareMigrations(files, ['0001', '0002_b', '0003']);
    expect(r.level).toBe(true);
    expect(report(r)).toContain('LEVEL');
  });
  it('says behind, listing what is missing, and flags applied SQL that has no file', () => {
    const r = compareMigrations(files, ['0001', '0009']);
    expect(r.missing).toEqual(['0002', '0003']);
    expect(r.unknown).toEqual(['0009']);
    expect(r.level).toBe(false);
    expect(report(r, 'prod')).toMatch(/BEHIND: not applied yet: 0002, 0003/);
    expect(report(r)).toContain('UNKNOWN');
  });
  it('finds a skipped number in the files', () => {
    expect(compareMigrations(['0001_a.sql', '0003_c.sql'], []).gaps).toEqual(['0003']);
  });
  it('the real migration folder has no gap, and the test database loads every file', () => {
    const f = listFiles();
    const r = compareMigrations(f, []);
    expect(r.gaps).toEqual([]);
    expect(r.duplicates).toEqual(['0042']); // known: two files carry 0042, both applied
    expect(MIGRATIONS.length).toBe(f.length);
    expect([...MIGRATIONS].sort()).toEqual(f);
  });
  it('the export script is read only and prints no secret', () => {
    const sh = readFileSync(new URL('../scripts/manual-export.sh', import.meta.url), 'utf8');
    expect(sh).toContain('pg_dump');
    expect(sh).not.toMatch(/\bpsql\b.*(insert|update|delete|drop)/i);
    expect(sh).not.toMatch(/echo[^\n]*(SUPABASE_DB_URL|BACKUP_PASSPHRASE)/);
  });
});
