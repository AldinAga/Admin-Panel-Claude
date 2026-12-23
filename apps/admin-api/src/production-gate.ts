import { isIP } from 'node:net';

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
export function isLocalDbHost(raw: string): boolean {
  let h = raw.trim().toLowerCase();
  if (h.startsWith('/') || h.startsWith('@')) return true; // unix socket path, or Linux abstract socket
  h = h.replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (h === 'localhost' || h.endsWith('.localhost')) return true;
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

// The connection string as node-postgres reads it: query parameters (host, hostaddr, user, password, database)
// override the URL authority and path, and whatever is still empty falls back to PGHOST, PGUSER, PGPASSWORD and
// PGDATABASE (the gate runs in the environment the app starts in). `labelOf` names where a value came from.
function databaseProblems(raw: string | undefined, env: NodeJS.ProcessEnv): string[] {
  if (!set(raw)) return ['DATABASE_URL is not set'];
  let url: URL;
  try {
    url = new URL(raw.trim());
    decodeURIComponent(url.username);
    decodeURIComponent(url.password);
    decodeURIComponent(url.hostname);
  } catch {
    return ['DATABASE_URL is not a valid URL (a password with @ / : must be percent-encoded or generated as hex)'];
  }
  const q = url.searchParams;
  const pick = (...vals: Array<string | undefined>) => vals.find((v) => v !== undefined && v !== '');
  const out: string[] = [];

  const queryHost = pick(q.get('host') ?? undefined, q.get('hostaddr') ?? undefined);
  const urlHost = decodeURIComponent(url.hostname);
  const envHost = pick(env.PGHOST);
  const hostSource = pick(queryHost, urlHost);
  const hosts = (hostSource ?? envHost ?? 'localhost').split(',');
  if (hosts.some(isLocalDbHost)) {
    if (hostSource !== undefined) out.push('DATABASE_URL points at a local database host (loopback, unspecified address or unix socket), the development default');
    else if (envHost !== undefined) out.push('PGHOST (used because DATABASE_URL has no host) points at a local database host (loopback, unspecified address or unix socket)');
    else out.push('DATABASE_URL has no host and PGHOST is unset, so the app connects to localhost, the development default');
  }

  const user = pick(q.get('user') ?? undefined, decodeURIComponent(url.username));
  const userFromEnv = user === undefined;
  if ((user ?? env.PGUSER) === 'postgres') {
    out.push(`${userFromEnv ? 'PGUSER (used because DATABASE_URL has no user)' : 'DATABASE_URL'} uses the default superuser (production uses its own role)`);
  }

  // .env.example and .env.test.example ship postgres:postgres@localhost and a database ending in _test.
  const password = pick(q.get('password') ?? undefined, decodeURIComponent(url.password));
  const passwordFromEnv = password === undefined && pick(env.PGPASSWORD) !== undefined;
  if ((password ?? env.PGPASSWORD ?? '').length < MIN_DB_PASSWORD) {
    out.push(`${passwordFromEnv ? 'PGPASSWORD (used because DATABASE_URL has no password)' : 'DATABASE_URL'} carries a development or short database password (production needs at least ${MIN_DB_PASSWORD} characters, generated)`);
  }

  // node-postgres reads `database`; libpq spells it `dbname`. Both are checked, as is PGDATABASE when the URL names none.
  const dbs = [url.pathname.replace(/^\//, ''), q.get('database') ?? '', q.get('dbname') ?? ''].map((d) => decodeURIComponent(d));
  const dbFromEnv = pick(...dbs) === undefined;
  if ((dbFromEnv ? [env.PGDATABASE ?? ''] : dbs).some((d) => d.endsWith('_test'))) {
    out.push(`${dbFromEnv ? 'PGDATABASE (used because DATABASE_URL has no database)' : 'DATABASE_URL'} points at a test database (name ends in _test)`);
  }
  return out;
}
export function productionGateProblems(env: NodeJS.ProcessEnv): string[] {
  if (env.NODE_ENV !== 'production' || env.ADMIN_DEPLOY_ENV === 'staging') return [];
  const problems = databaseProblems(env.DATABASE_URL, env);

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

  if (env.ALERT_PROVIDER === 'telegram') {
    for (const name of ['TELEGRAM_BOT_TOKEN', 'TELEGRAM_CHAT_ID']) {
      if (!set(env[name])) problems.push(`${name} is empty while ALERT_PROVIDER=telegram`);
    }
  }
  return problems;
}

export function assertProductionConfig(env: NodeJS.ProcessEnv): void {
  const problems = productionGateProblems(env);
  if (problems.length > 0) throw new Error(`Production start refused (NODE_ENV=production):\n- ${problems.join('\n- ')}`);
}
