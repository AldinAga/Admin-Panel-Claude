export interface AppConfig {
  port: number;
  databaseUrl: string;
  signingKeysDir: string;
  licenseLeaseDays: number;
  graceDays: number;
}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name];
  if (value === undefined || value.trim() === '') {
    throw new Error(`Missing required environment variable ${name}`);
  }
  return value;
}

// Strict integer parsing with explicit bounds: Number('') is 0 and
// parseInt('12abc') is 12, either of which would silently turn a typo into a
// plausible-looking setting. A variable that is set but empty is an error, not
// "unset", so a blank line in .env cannot quietly fall back to the default.
function intInRange(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const raw = env[name];
  if (raw === undefined) return fallback;
  const text = raw.trim();
  const value = Number(text);
  if (!/^\d+$/.test(text) || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(
      `Environment variable ${name} must be an integer between ${min} and ${max}, got "${raw}"`,
    );
  }
  return value;
}

// Lease and grace are capped (10 years / 1 year): an absurd value from a typo
// would mint licenses that effectively never expire or never lock.
export function loadConfig(env: NodeJS.ProcessEnv): AppConfig {
  return {
    port: intInRange(env, 'ADMIN_API_PORT', 4100, 1, 65535),
    databaseUrl: required(env, 'DATABASE_URL'),
    signingKeysDir: required(env, 'SIGNING_KEYS_DIR'),
    licenseLeaseDays: intInRange(env, 'LICENSE_LEASE_DAYS', 30, 1, 3650),
    graceDays: intInRange(env, 'GRACE_DAYS', 7, 0, 365),
  };
}
