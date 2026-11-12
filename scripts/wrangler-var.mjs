// Prints one value from the "vars" block of wrangler.jsonc, so workflows read
// the same config file as the Worker instead of keeping a second copy.
// Usage: node scripts/wrangler-var.mjs SUPABASE_URL
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/** Parse JSONC: drops // and /* *\/ comments and trailing commas, leaves strings alone. */
export function parseJsonc(src) {
  let out = '';
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (ch === '"') {
      const start = i;
      for (i++; i < src.length && src[i] !== '"'; i++) if (src[i] === '\\') i++;
      out += src.slice(start, i + 1);
    } else if (ch === '/' && src[i + 1] === '/') {
      while (i < src.length && src[i] !== '\n') i++;
      out += '\n';
    } else if (ch === '/' && src[i + 1] === '*') {
      i = src.indexOf('*/', i + 2) + 1;
      if (i === 0) throw new Error('unclosed comment');
    } else out += ch;
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, '$1'));
}

export function wranglerVars(path = new URL('../wrangler.jsonc', import.meta.url)) {
  return parseJsonc(readFileSync(path, 'utf8')).vars ?? {};
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const name = process.argv[2];
  const value = wranglerVars()[name];
  if (typeof value !== 'string' || !value) {
    console.error(`wrangler.jsonc has no var ${name}`);
    process.exit(1);
  }
  process.stdout.write(value);
}
