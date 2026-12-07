import { isAbsolute } from 'node:path';
import { parseTrustProxy } from './common/trust-proxy';

export interface AppConfig {
  port: number;
  databaseUrl: string;
  signingKeysDir: string;
  // false (default) | hop count | trusted addresses; see parseTrustProxy.
  trustProxy: false | number | string[];
  // Multiplies every throttler limit. For E2E suites that hammer one address;
  // 1 (the default) is the only production value.
  throttleMultiplier: number;
  // Must be the same in the API and the worker; read from the environment at use, validated here at start.
  silentAfterMinutes: number;
}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name];
  if (value === undefined || value.trim() === '') {
    throw new Error(`Missing required environment variable ${name}`);
  }
  return value;
}

// The API and the worker are launched from different working directories, so a
// relative key directory would resolve to two different folders: the API would
// write the private key where the worker never looks, and every licence issued
// by the worker would fail with signing_key_unavailable (Ruling R15).
function absolutePath(env: NodeJS.ProcessEnv, name: string): string {
  const value = required(env, name);
  if (!isAbsolute(value)) {
    throw new Error(
      `Promenljiva okruženja ${name} mora biti apsolutna putanja (npr. D:/admin-panel/keys ili /var/lib/admin-panel/keys), dobijeno "${value}"`,
    );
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

// Also read by the throttler module factory, which runs outside loadConfig.
export const parseThrottleMultiplier = (env: NodeJS.ProcessEnv): number => intInRange(env, 'THROTTLE_MULTIPLIER', 1, 1, 1000);

// Read by the dashboard, the fleet filter and the worker's silent sweep, none of which go through loadConfig.
export const parseSilentAfterMinutes = (env: NodeJS.ProcessEnv): number => intInRange(env, 'SILENT_AFTER_MINUTES', 30, 5, 10080);

export function loadConfig(env: NodeJS.ProcessEnv): AppConfig {
  return {
    port: intInRange(env, 'ADMIN_API_PORT', 4100, 1, 65535),
    databaseUrl: required(env, 'DATABASE_URL'),
    signingKeysDir: absolutePath(env, 'SIGNING_KEYS_DIR'),
    trustProxy: parseTrustProxy(env.TRUST_PROXY),
    throttleMultiplier: parseThrottleMultiplier(env),
    silentAfterMinutes: parseSilentAfterMinutes(env),
  };
}
