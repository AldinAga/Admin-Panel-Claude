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

function databaseProblems(raw: string | undefined): string[] {
  if (!set(raw)) return ['DATABASE_URL is not set'];
  let url: URL;
  let user: string;
  let password: string;
  try {
    url = new URL(raw.trim());
    user = decodeURIComponent(url.username);
    password = decodeURIComponent(url.password);
  } catch {
    return ['DATABASE_URL is not a valid URL (a password with @ / : must be percent-encoded or generated as hex)'];
  }
  const out: string[] = [];
  // .env.example and .env.test.example ship postgres:postgres@localhost and a database ending in _test.
  if (password.length < MIN_DB_PASSWORD) {
    out.push(`DATABASE_URL carries a development or short database password (production needs at least ${MIN_DB_PASSWORD} characters, generated)`);
  }
  if (user === 'postgres') out.push('DATABASE_URL uses the default superuser (production uses its own role)');
  if (['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) out.push('DATABASE_URL points at localhost, the development default');
  if (url.pathname.replace(/^\//, '').endsWith('_test')) out.push('DATABASE_URL points at a test database (name ends in _test)');
  return out;
}

export function productionGateProblems(env: NodeJS.ProcessEnv): string[] {
  if (env.NODE_ENV !== 'production' || env.ADMIN_DEPLOY_ENV === 'staging') return [];
  const problems = databaseProblems(env.DATABASE_URL);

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
