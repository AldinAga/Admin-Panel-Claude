import { createRequire } from 'node:module';
import { isIP } from 'node:net';
import { effectiveAlertProvider } from './alerts/alert-provider';

// Production start gate for admin-api, admin-worker and the migrate step (docs/go-live-checklist.md).
// With NODE_ENV=production the process refuses to start when the environment still carries a development
// default, a test value or a switch that is only meant for tests and staging. All problems come in ONE error,
// so the owner fixes the file once. Messages name the VARIABLE and the rule, never the value.
// Staging runs the same image with NODE_ENV=production (infra/staging/Dockerfile), so its compose sets
// ADMIN_DEPLOY_ENV=staging; the production compose pins ADMIN_DEPLOY_ENV=production over anything in app.env.
// admin-web has its own copy of the rules that apply to it (apps/admin-web/server.js, assertProductionWeb).

const MIN_DB_PASSWORD = 16;

const set = (v: string | undefined): v is string => v !== undefined && v.trim() !== '';

// A proxy list that names containers one by one: no hop count, no network wider than a single host.
export function isExactProxyList(raw: string | undefined): boolean {
  const text = (raw ?? '').trim();
  if (text === '' || text.toLowerCase() === 'off') return true;
  return text.split(',').every((entry) => {
    const [addr, prefix, ...rest] = entry.trim().split('/');
    const family = isIP(addr);
    return family !== 0 && rest.length === 0 && (prefix === undefined || prefix === (family === 4 ? '32' : '128'));
  });
}

// Local means "this machine, not a separate database server": loopback, the unspecified address, a unix socket.
// Numeric hosts are read the way getaddrinfo does (127.1, 0x7f.0.0.1, 2130706433), so odd spellings cannot slip by.
// Names the standard /etc/hosts files (Debian, Fedora, macOS) map to this machine or to a non-server address.
export const LOCAL_NAMES: ReadonlySet<string> = new Set([
  'localhost.localdomain', 'localhost4', 'localhost4.localdomain4', 'localhost6', 'localhost6.localdomain6',
  'ip6-localhost', 'ip6-loopback', 'ip6-localnet', 'ip6-mcastprefix', 'ip6-allnodes', 'ip6-allrouters', 'broadcasthost', 'loopback',
  // Other spellings of this machine: older /etc/hosts, and the name Docker Desktop gives the host.
  'ip6-allhosts', 'ipv6-localhost', 'ipv6-loopback', 'host.docker.internal',
]);

export function isLocalDbHost(raw: string): boolean {
  let h = raw.trim().toLowerCase();
  if (h.startsWith('/') || h.startsWith('@')) return true; // unix socket path, or Linux abstract socket
  h = h.replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (h === 'localhost' || h.endsWith('.localhost') || LOCAL_NAMES.has(h)) return true;
  if (h.includes(':')) {
    const mapped = /^(.*:)(\d+\.\d+\.\d+\.\d+)$/.exec(h); // ::ffff:127.0.0.1
    if (mapped) return isLocalDbHost(mapped[2]) && /^(0*:)+(ffff:)?$/.test(mapped[1]);
    const [head, tail, ...more] = h.split('::');
    if (more.length > 0 || isIP(h) !== 6) return false;
    const a = head === '' ? [] : head.split(':');
    const b = tail === undefined || tail === '' ? [] : tail.split(':');
    const groups = tail === undefined ? a : [...a, ...Array<string>(8 - a.length - b.length).fill('0'), ...b];
    const n = groups.map((g) => parseInt(g, 16));
    if (n.length === 8 && n.slice(0, 5).every((x) => x === 0) && n[5] === 0xffff) return n[6] >> 8 === 127 || n[6] >> 8 === 0; // URL parsing rewrites ::ffff:127.0.0.1 to ::ffff:7f00:1
    return n.length === 8 && n.slice(0, 7).every((x) => x === 0) && (n[7] === 0 || n[7] === 1);
  }
  const parts = h.split('.');
  if (!parts.every((p) => /^(0x[0-9a-f]+|\d+)$/.test(p)) || parts.length > 4) return false;
  const num = (p: string) => (/^0x/.test(p) ? parseInt(p, 16) : /^0\d/.test(p) ? parseInt(p, 8) : parseInt(p, 10));
  const first = parts.length === 1 ? Math.floor(num(parts[0]) / 2 ** 24) : num(parts[0]);
  return first === 127 || first === 0;
}

// pg-connection-string is pg's own parser and not a direct dependency here, so it is resolved from pg itself:
// the gate then judges exactly what the pool will connect to (last query parameter wins, `?database=` is ignored,
// `hostaddr` is not read, ...). It is loaded lazily so a missing package surfaces as a gate problem, not a crash.
type PgParsed = Record<string, string | null | undefined>;
export type PgParse = (s: string) => PgParsed;
export const loadPgParser = (): PgParse => (createRequire(require.resolve('pg'))('pg-connection-string') as { parse: PgParse }).parse;
// The values pg will use (pg/lib/connection-parameters.js, val()): the parsed value when truthy, else PGHOST / PGUSER /
// PGPASSWORD / PGDATABASE, else the default (host localhost, database = user). The gate runs in the app's environment.
function databaseProblems(raw: string | undefined, env: NodeJS.ProcessEnv, loader: () => PgParse): string[] {
  if (!set(raw)) return ['DATABASE_URL is not set'];
  const unreadable = (why: string) => [`DATABASE_URL ${why}`];
  // pg would read anything else as a relative URL against a dummy host, and socket: puts the path in the host.
  if (!/^postgres(ql)?:\/\//i.test(raw)) return unreadable('must start with postgres:// or postgresql:// (a socket: URL, a bare path or text without a scheme is refused)');
  let parse: PgParse;
  try {
    parse = loader();
  } catch {
    return unreadable('cannot be checked: the gate could not load pg-connection-string from the pg package (check the installation)');
  }
  let cfg: PgParsed;
  try {
    cfg = parse(raw);
  } catch {
    return unreadable('cannot be parsed the way node-postgres parses it (a password with @ / : must be percent-encoded or generated as hex)');
  }
  // pg ignores hostaddr, so a URL that carries one looks like it connects elsewhere than it does.
  if ('hostaddr' in cfg) return unreadable('carries a hostaddr parameter, which node-postgres ignores (use host)');

  const out: string[] = [];
  const hostFromUrl = !!cfg.host;
  const host = cfg.host || env.PGHOST || 'localhost';
  if (host.split(',').some(isLocalDbHost)) {
    if (hostFromUrl) out.push('DATABASE_URL points at a local database host (loopback, unspecified address or unix socket), the development default');
    else if (env.PGHOST) out.push('PGHOST (used because DATABASE_URL has no host) points at a local database host (loopback, unspecified address or unix socket)');
    else out.push('DATABASE_URL has no host and PGHOST is unset, so the app connects to localhost, the development default');
  }

  const user = cfg.user || env.PGUSER;
  if (user === 'postgres') out.push(`${cfg.user ? 'DATABASE_URL' : 'PGUSER (used because DATABASE_URL has no user)'} uses the default superuser (production uses its own role)`);

  // .env.example and .env.test.example ship postgres:postgres@localhost and a database ending in _test.
  const password = cfg.password || env.PGPASSWORD || '';
  if (password.length < MIN_DB_PASSWORD) {
    out.push(`${cfg.password || !env.PGPASSWORD ? 'DATABASE_URL' : 'PGPASSWORD (used because DATABASE_URL has no password)'} carries a development or short database password (production needs at least ${MIN_DB_PASSWORD} characters, generated)`);
  }

  const database = cfg.database || env.PGDATABASE || user || '';
  if (database.endsWith('_test')) {
    out.push(`${cfg.database ? 'DATABASE_URL' : env.PGDATABASE ? 'PGDATABASE (used because DATABASE_URL has no database)' : 'DATABASE_URL (no database named, pg uses the user name)'} points at a test database (name ends in _test)`);
  }
  return out;
}
export function productionGateProblems(env: NodeJS.ProcessEnv, loader: () => PgParse = loadPgParser): string[] {
  if (env.NODE_ENV !== 'production' || env.ADMIN_DEPLOY_ENV === 'staging') return [];
  const problems = databaseProblems(env.DATABASE_URL, env, loader);

  // .env.example ships D:/admin-panel/keys and .env.test.example D:/admin-panel/keys-test (Windows development paths).
  const keysDir = env.SIGNING_KEYS_DIR ?? '';
  if (/^[A-Za-z]:[\\/]/.test(keysDir.trim()) || /keys-test/.test(keysDir)) {
    problems.push('SIGNING_KEYS_DIR is a development or test key folder (a drive path or keys-test)');
  }

  if (env.THROTTLE_MULTIPLIER !== undefined && env.THROTTLE_MULTIPLIER.trim() !== '1') {
    problems.push('THROTTLE_MULTIPLIER loosens every rate limit; only the default 1 is allowed (leave it unset)');
  }
  if (set(env.ADMIN_WEB_INSECURE_COOKIES)) problems.push('ADMIN_WEB_INSECURE_COOKIES drops Secure from the session cookies (staging only; leave it unset)');
  if (env.BILLING_EUR_CASH === 'true') problems.push('BILLING_EUR_CASH=true is off in production until the accountant confirms (leave it unset)');

  if (!isExactProxyList(env.TRUST_PROXY)) {
    problems.push('TRUST_PROXY must list exact proxy addresses (cloudflared, admin-web), not a hop count, a network or a wildcard');
  }
  const trustProxyEmpty = !set(env.TRUST_PROXY) || env.TRUST_PROXY.trim().toLowerCase() === 'off';
  if (env.TRUST_CF_CONNECTING_IP === 'true' && trustProxyEmpty) {
    problems.push('TRUST_CF_CONNECTING_IP=true needs TRUST_PROXY with exact addresses; alone it lets any caller choose its address');
  }

  // Production without alarms is a forgotten line in app.env, so only telegram passes (unset, empty and any other
  // provider are refused). The default comes from alert-provider.ts, the same function the app reads.
  if (effectiveAlertProvider(env) !== 'telegram') {
    problems.push('ALERT_PROVIDER must be telegram in production (unset, empty or any other provider sends no alarms)');
  } else {
    // Shapes: bot token is <digits>:<secret>, chat id is an integer (negative for groups). Same trim as alert-config.ts.
    const shapes: Array<[string, RegExp, string]> = [
      ['TELEGRAM_BOT_TOKEN', /^\d+:[A-Za-z0-9_-]+$/, 'must look like <digits>:<letters, digits, _ or ->'],
      ['TELEGRAM_CHAT_ID', /^-?\d+$/, 'must be an integer (negative for a group)'],
    ];
    for (const [name, shape, rule] of shapes) {
      const value = env[name];
      if (!set(value)) problems.push(`${name} is empty while ALERT_PROVIDER=telegram`);
      else if (!shape.test(value.trim())) problems.push(`${name} ${rule}`);
    }
  }
  return problems;
}

export function assertProductionConfig(env: NodeJS.ProcessEnv): void {
  const problems = productionGateProblems(env);
  if (problems.length > 0) throw new Error(`Production start refused (NODE_ENV=production):\n- ${problems.join('\n- ')}`);
}
