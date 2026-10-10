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

// Strict integer parsing: Number('') is 0 and parseInt('12abc') is 12, either
// of which would silently turn a typo into a plausible-looking setting.
function intOrDefault(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  if (!/^\d+$/.test(raw.trim())) {
    throw new Error(`Environment variable ${name} must be a non-negative integer, got "${raw}"`);
  }
  return Number(raw.trim());
}

export function loadConfig(env: NodeJS.ProcessEnv): AppConfig {
  return {
    port: intOrDefault(env, 'ADMIN_API_PORT', 4100),
    databaseUrl: required(env, 'DATABASE_URL'),
    signingKeysDir: required(env, 'SIGNING_KEYS_DIR'),
    licenseLeaseDays: intOrDefault(env, 'LICENSE_LEASE_DAYS', 30),
    graceDays: intOrDefault(env, 'GRACE_DAYS', 7),
  };
}
