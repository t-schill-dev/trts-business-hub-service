// Watches Supabase Auth for calls that skip the API Worker (and so its lockout and Turnstile check).
// The Worker reaches Supabase from Cloudflare addresses. A sign-in call from any other address went
// straight to Supabase with the public key. Run daily by .github/workflows/watch-direct-auth.yml.
//
//   SUPABASE_ACCESS_TOKEN=... node scripts/watch-direct-auth.mjs <project-ref> [--minutes 1430]
//
// Exit 0: nothing found. Exit 1: direct calls found (the failed run is the alert). Exit 2: it could not check
// (a silent watch is worse than a noisy one). Prints addresses and counts only, never keys or codes.
// WATCH_ALLOWED_IPS: extra addresses to ignore, comma separated (for example your own, when you test by hand).
import { fileURLToPath } from 'node:url';

/** Auth paths a person signs in with. Admin and health paths are left out: they need keys the public does not have. */
export const AUTH_PATH = '^/auth/v1/(verify|token|otp|magiclink|recover|signup|resend|factors|user|logout|reauthenticate)';
export const FAILED_PER_ADDRESS = 20;

export function buildQuery() {
  return `select
  log_attributes['request.path'] as path,
  log_attributes['request.method'] as method,
  if(log_attributes['request.headers.cf_connecting_ip'] != '', log_attributes['request.headers.cf_connecting_ip'], log_attributes['request.headers.x_real_ip']) as ip,
  log_attributes['request.cf.asOrganization'] as org,
  log_attributes['response.status_code'] as status,
  count() as n
from logs
where source = 'edge_logs' and match(log_attributes['request.path'], '${AUTH_PATH}')
group by path, method, ip, org, status
limit 1000`;
}

function v4(ip) {
  const p = ip.split('.').map(Number);
  return p.length === 4 && p.every((n) => Number.isInteger(n) && n >= 0 && n <= 255) ? p : null;
}
function v6(ip) {
  if (!ip.includes(':')) return null;
  let [head, tail = null] = ip.split('::');
  const h = head ? head.split(':') : [];
  const t = tail === null ? [] : tail ? tail.split(':') : [];
  const fill = tail === null ? 0 : 8 - h.length - t.length;
  const groups = [...h, ...Array(Math.max(fill, 0)).fill('0'), ...t];
  if (groups.length !== 8) return null;
  const n = groups.map((g) => parseInt(g || '0', 16));
  return n.every((x) => Number.isInteger(x) && x >= 0 && x <= 0xffff) ? n : null;
}
function bits(words, size) {
  let out = 0n;
  for (const w of words) out = (out << BigInt(size)) | BigInt(w);
  return out;
}

/** True when the address lies inside the CIDR range (IPv4 or IPv6). Anything unparseable is "no". */
export function inCidr(ip, cidr) {
  const [base, lenText] = cidr.split('/');
  const len = Number(lenText);
  const a = v4(ip), b = v4(base);
  if (a && b) return len >= 0 && len <= 32 && bits(a, 8) >> BigInt(32 - len) === bits(b, 8) >> BigInt(32 - len);
  const c = v6(ip), d = v6(base);
  if (c && d) return len >= 0 && len <= 128 && bits(c, 16) >> BigInt(128 - len) === bits(d, 16) >> BigInt(128 - len);
  return false;
}

/**
 * Sorts log rows into findings. rows: {path, method, ip, status}. ranges: Cloudflare CIDRs. allowed: extra addresses.
 * Returns {outside: [{ip, calls, paths}], noisy: [{ip, failed}], total, fromCloudflare}.
 */
export function classify(rows, ranges, allowed = []) {
  const outside = new Map();
  const failed = new Map();
  let fromCloudflare = 0;
  for (const r of rows) {
    const ip = (r.ip || '').trim();
    if (!ip || allowed.includes(ip)) continue;
    if (ranges.some((c) => inCidr(ip, c))) {
      fromCloudflare += Number(r.n) || 1;
      continue;
    }
    const n = Number(r.n) || 1; // rows are grouped by the query; n is how many calls the row stands for
    const o = outside.get(ip) ?? { ip, calls: 0, paths: new Set() };
    o.calls += n;
    o.paths.add(`${r.method} ${r.path}`);
    outside.set(ip, o);
    if (Number(r.status) >= 400) failed.set(ip, (failed.get(ip) ?? 0) + n);
  }
  return {
    outside: [...outside.values()].map((o) => ({ ip: o.ip, calls: o.calls, paths: [...o.paths].sort() })).sort((x, y) => y.calls - x.calls),
    noisy: [...failed].filter(([, n]) => n >= FAILED_PER_ADDRESS).map(([ip, n]) => ({ ip, failed: n })),
    total: rows.reduce((sum, r) => sum + (Number(r.n) || 1), 0),
    fromCloudflare,
  };
}

async function main() {
  const ref = process.argv[2];
  const minutes = Number(process.argv[process.argv.indexOf('--minutes') + 1]) || 1430; // the logs API allows at most 24 hours
  const token = process.env.SUPABASE_ACCESS_TOKEN;
  if (!ref || !token) {
    console.error('Usage: SUPABASE_ACCESS_TOKEN=... node scripts/watch-direct-auth.mjs <project-ref> [--minutes N]');
    process.exit(2);
  }
  const allowed = (process.env.WATCH_ALLOWED_IPS || '').split(',').map((s) => s.trim()).filter(Boolean);
  const end = new Date();
  const start = new Date(end.getTime() - minutes * 60_000);
  const url = new URL(`https://api.supabase.com/v1/projects/${ref}/analytics/endpoints/logs`);
  url.searchParams.set('sql', buildQuery());
  url.searchParams.set('iso_timestamp_start', start.toISOString());
  url.searchParams.set('iso_timestamp_end', end.toISOString());
  const [logs, r4, r6] = await Promise.all([
    fetch(url, { headers: { Authorization: `Bearer ${token}` } }),
    fetch('https://www.cloudflare.com/ips-v4'),
    fetch('https://www.cloudflare.com/ips-v6'),
  ]);
  if (!logs.ok || !r4.ok || !r6.ok) throw new Error(`Could not read logs (${logs.status}) or Cloudflare ranges (${r4.status}, ${r6.status}).`);
  const body = await logs.json();
  const rows = body.result ?? body.data;
  if (!Array.isArray(rows)) throw new Error('The logs answer had no result list.');
  const ranges = [...(await r4.text()).split('\n'), ...(await r6.text()).split('\n')].map((s) => s.trim()).filter(Boolean);
  if (ranges.length < 10) throw new Error('The Cloudflare address list looks wrong.');
  const res = classify(rows, ranges, allowed);
  console.log(`Project ${ref}, last ${minutes} minutes: ${res.total} sign-in calls, ${res.fromCloudflare} from Cloudflare (the Worker), ${res.outside.length} other addresses.`);
  for (const o of res.outside) console.log(`  DIRECT: ${o.ip}, ${o.calls} calls: ${o.paths.join('; ')}`);
  for (const n of res.noisy) console.log(`  GUESSING?: ${n.ip} had ${n.failed} failed calls`);
  if (rows.length >= 1000) console.log('  Note: 1000 grouped rows is the limit, so the window may hold more.');
  process.exit(res.outside.length ? 1 : 0);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    console.error('Watch could not run:', e instanceof Error ? e.message : e);
    process.exit(2);
  });
}
