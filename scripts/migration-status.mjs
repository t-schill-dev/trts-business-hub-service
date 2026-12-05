// Read-only: compares the migration files in supabase/migrations with the migrations a Supabase project
// reports as applied, and says whether the project is behind, ahead or level. It never writes anything.
//
// Usage:
//   node scripts/migration-status.mjs --applied applied.txt     (one version per line, e.g. 0057 or 0057_today_owner_steps)
//   node scripts/migration-status.mjs --dry-run                 (no database: lists the files and the newest number)
//
// To get applied.txt for one project, run this in that project's Supabase SQL editor and paste the column into a file:
//   select version from supabase_migrations.schema_migrations order by version;
// (if your migrations were applied by hand and that table is empty, list them yourself in the same format).
// No keys or passwords are used or printed.
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/** The 4-digit number at the start of a migration name or version, or null. */
export const numberOf = (s) => (/^(\d{4})(?:_|$)/.exec(String(s).trim()) || [])[1] ?? null;

/** Pure comparison. files: file names; applied: lines from the project. */
export function compareMigrations(files, applied) {
  const allNums = files.map(numberOf).filter(Boolean).sort();
  const duplicates = [...new Set(allNums.filter((n, i) => allNums.indexOf(n) !== i))]; // two files share a number
  const fileNums = [...new Set(allNums)];
  const appliedNums = [...new Set(applied.map(numberOf).filter(Boolean))].sort();
  const missing = fileNums.filter((n) => !appliedNums.includes(n));
  const unknown = appliedNums.filter((n) => !fileNums.includes(n));
  const gaps = fileNums.filter((n, i) => i > 0 && Number(n) !== Number(fileNums[i - 1]) + 1);
  const newest = (a) => (a.length ? a[a.length - 1] : null);
  return {
    filesNewest: newest(fileNums),
    appliedNewest: newest(appliedNums),
    missing, // in the repo, not applied: the project is behind
    unknown, // applied, no file here: someone ran SQL that is not in the repo
    gaps, // a number is skipped in the files
    duplicates, // two files share one number (0042 does today; both are applied, nothing to do)
    level: missing.length === 0 && unknown.length === 0,
  };
}

export function report(r, label = 'this project') {
  const lines = [`Files in the repo: newest is ${r.filesNewest}.`, `Applied on ${label}: newest is ${r.appliedNewest ?? 'none'}.`];
  if (r.level) lines.push('LEVEL: every file is applied and nothing else is.');
  if (r.missing.length) lines.push(`BEHIND: not applied yet: ${r.missing.join(', ')}. Apply them in order, one at a time.`);
  if (r.unknown.length) lines.push(`UNKNOWN: applied but no file in the repo: ${r.unknown.join(', ')}. Find out who ran it and add the file.`);
  if (r.gaps.length) lines.push(`GAP in the files before: ${r.gaps.join(', ')}.`);
  if (r.duplicates.length) lines.push(`NOTE: two files share the number ${r.duplicates.join(', ')}. Known and harmless if both are applied.`);
  return lines.join('\n');
}

const here = fileURLToPath(new URL('..', import.meta.url));
export const listFiles = (dir = `${here}supabase/migrations`) => readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const files = listFiles();
  if (args.includes('--dry-run') || !args.includes('--applied')) {
    console.log(`Dry run: ${files.length} migration files, newest ${numberOf(files[files.length - 1])}.`);
    console.log('Give --applied <file> to compare with a project. Nothing was read from any database.');
    process.exit(0);
  }
  const path = args[args.indexOf('--applied') + 1];
  const applied = readFileSync(path, 'utf8').split('\n').filter((l) => l.trim() && !/^version/i.test(l.trim()) && !/^-+$/.test(l.trim()));
  const r = compareMigrations(files, applied);
  console.log(report(r, path));
  process.exit(r.level ? 0 : 1);
}
