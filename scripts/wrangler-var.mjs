// Prints one variable of one environment from wrangler.jsonc, so workflows read
// the same config file as the Worker instead of keeping a second copy.
// Usage: node scripts/wrangler-var.mjs SUPABASE_URL [dev|uat|prod]   (default dev)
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

export function wranglerConfig(path = new URL('../wrangler.jsonc', import.meta.url)) {
  return parseJsonc(readFileSync(path, 'utf8'));
}

/** The variables of one environment: dev = top level, uat/prod = env blocks. */
export function wranglerVars(environment = 'dev', path) {
  const cfg = wranglerConfig(path);
  if (environment === 'dev') return cfg.vars ?? {};
  const block = cfg.env?.[environment];
  if (!block) throw new Error(`wrangler.jsonc has no environment ${environment}`);
  return block.vars ?? {};
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [name, environment = 'dev'] = process.argv.slice(2);
  const value = wranglerVars(environment)[name];
  if (typeof value !== 'string' || !value) {
    console.error(`wrangler.jsonc has no var ${name} for ${environment}`);
    process.exit(1);
  }
  process.stdout.write(value);
}
