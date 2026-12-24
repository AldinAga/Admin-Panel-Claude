import { isAbsolute } from 'node:path';
import { parseAlertConfig } from './alerts/alert-config';
import { parseTrustProxy } from './common/trust-proxy';

export interface AppConfig {
  port: number;
  databaseUrl: string;
  signingKeysDir: string;
  // false (default) | hop count | trusted addresses; see parseTrustProxy.
  trustProxy: false | number | string[];
  // Cloudflare Tunnel: take the client address from CF-Connecting-IP, but only from a trusted peer. Needs TRUST_PROXY.
  trustCfConnectingIp: boolean;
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

// Requests per minute one automation key (mk_...) may make; read by the key service, outside loadConfig.
export const parseApiKeyRateLimit = (env: NodeJS.ProcessEnv): number => intInRange(env, 'API_KEY_RATE_LIMIT_PER_MINUTE', 120, 1, 100_000);

// Wrong X-TOTP codes one operator may send before further TOTP checks are refused for lockMinutes (also the counting window).
export const parseTotpLockout = (env: NodeJS.ProcessEnv): { failures: number; lockMinutes: number } => ({
  failures: intInRange(env, 'TOTP_MAX_FAILURES', 5, 1, 100),
  lockMinutes: intInRange(env, 'TOTP_LOCK_MINUTES', 15, 1, 1440),
});

// Read by the dashboard, the fleet filter and the worker's silent sweep, none of which go through loadConfig.
export const parseSilentAfterMinutes = (env: NodeJS.ProcessEnv): number => intInRange(env, 'SILENT_AFTER_MINUTES', 30, 5, 10080);

export interface BillingSeller {
  name: string;
  pib: string;
  mb: string;
  address: string;
  account: string;
}

export interface BillingConfig {
  // false until the owner switches invoicing on (B2).
  autoInvoice: boolean;
  // Day of the month BEFORE the period's start month on which the worker may issue that period's invoice
  // (15: an invoice for a period starting on 1 April goes out on 15 March, Belgrade time).
  issueDay: number;
  // payer: charges VAT at vatRateBp. non_payer: VAT 0 and vatNote on every invoice.
  sellerVatStatus: 'payer' | 'non_payer';
  // on: invoices to buyers with a PIB start as SEF pending. off: nothing goes to SEF.
  sefMode: 'off' | 'on';
  // Sifra placanja (3 digits) printed with the payment instructions. 221 is NOT confirmed with the accountant.
  paymentCode: string;
  vatRateBp: number;
  // Legal exemption text, required when vatRateBp is 0 (B3).
  vatNote: string | null;
  // Null until all five BILLING_SELLER_* are set (B5).
  seller: BillingSeller | null;
  providers: { sef: 'noop'; pdf: 'noop'; mail: 'noop' };
}

const SELLER_VARS = ['BILLING_SELLER_NAME', 'BILLING_SELLER_PIB', 'BILLING_SELLER_MB', 'BILLING_SELLER_ADDRESS', 'BILLING_SELLER_ACCOUNT'] as const;

function enumOf<T extends string>(env: NodeJS.ProcessEnv, name: string, allowed: readonly T[], fallback: T): T {
  const raw = env[name];
  if (raw === undefined) return fallback;
  if (!(allowed as readonly string[]).includes(raw)) throw new Error(`Environment variable ${name} must be one of ${allowed.join(', ')}, got "${raw}"`);
  return raw as T;
}

// Only Noop exists; any other name must stop the process at deploy, not at the first invoice (B18).
function providerName(env: NodeJS.ProcessEnv, name: string): 'noop' {
  const raw = env[name];
  if (raw === undefined || raw === 'noop') return 'noop';
  throw new Error(`Environment variable ${name}: unknown provider "${raw}" (only "noop" is available)`);
}

// Read by the API, the worker and the billing services (through the BILLING_CONFIG token), and
// validated at boot by loadConfig and the worker's main.
export function parseBillingConfig(env: NodeJS.ProcessEnv): Readonly<BillingConfig> {
  const rawAuto = env.BILLING_AUTO_INVOICE;
  if (rawAuto !== undefined && rawAuto !== 'true' && rawAuto !== 'false') {
    throw new Error(`Environment variable BILLING_AUTO_INVOICE must be "true" or "false", got "${rawAuto}"`);
  }
  if (env.BILLING_LEAD_DAYS !== undefined) {
    throw new Error('BILLING_LEAD_DAYS was replaced by BILLING_ISSUE_DAY (invoices go out on that day of the month before the period); remove BILLING_LEAD_DAYS');
  }
  const sellerVatStatus = enumOf(env, 'BILLING_SELLER_VAT_STATUS', ['payer', 'non_payer'], 'payer');
  const sefMode = enumOf(env, 'BILLING_SEF_MODE', ['off', 'on'], 'off');
  const paymentCode = env.BILLING_PAYMENT_CODE === undefined ? '221' : env.BILLING_PAYMENT_CODE.trim();
  if (!/^[0-9]{3}$/.test(paymentCode)) {
    throw new Error(`Environment variable BILLING_PAYMENT_CODE must be three digits, got "${env.BILLING_PAYMENT_CODE}"`);
  }
  // A non-payer charges no VAT: an explicit non-zero rate contradicts it and is refused, not overridden.
  if (sellerVatStatus === 'non_payer' && env.BILLING_VAT_RATE_BP !== undefined && intInRange(env, 'BILLING_VAT_RATE_BP', 0, 0, 10000) !== 0) {
    throw new Error('BILLING_VAT_RATE_BP must be 0 or unset when BILLING_SELLER_VAT_STATUS is non_payer');
  }
  const vatRateBp = sellerVatStatus === 'non_payer' ? 0 : intInRange(env, 'BILLING_VAT_RATE_BP', 2000, 0, 10000);
  const note = env.BILLING_VAT_NOTE?.trim();
  if (vatRateBp === 0 && !note) {
    throw new Error('BILLING_VAT_NOTE (the legal exemption text printed on the invoice) is required when BILLING_VAT_RATE_BP is 0 or the seller is a non_payer');
  }
  const set = SELLER_VARS.filter((v) => env[v] !== undefined && env[v]!.trim() !== '');
  if (set.length !== 0 && set.length !== SELLER_VARS.length) {
    const missing = SELLER_VARS.filter((v) => !set.includes(v));
    throw new Error(`A half-configured seller: set all five BILLING_SELLER_* variables or none (missing ${missing.join(', ')})`);
  }
  const seller: BillingSeller | null =
    set.length === 0
      ? null
      : {
          name: env.BILLING_SELLER_NAME!.trim(),
          pib: env.BILLING_SELLER_PIB!.trim(),
          mb: env.BILLING_SELLER_MB!.trim(),
          address: env.BILLING_SELLER_ADDRESS!.trim(),
          account: env.BILLING_SELLER_ACCOUNT!.trim(),
        };
  return Object.freeze({
    autoInvoice: rawAuto === 'true',
    issueDay: intInRange(env, 'BILLING_ISSUE_DAY', 15, 1, 28),
    sellerVatStatus,
    sefMode,
    paymentCode,
    vatRateBp,
    vatNote: vatRateBp === 0 ? note! : note || null,
    seller,
    providers: { sef: providerName(env, 'SEF_PROVIDER'), pdf: providerName(env, 'INVOICE_PDF_PROVIDER'), mail: providerName(env, 'MAIL_PROVIDER') },
  });
}

export function loadConfig(env: NodeJS.ProcessEnv): AppConfig {
  // Boot check only: a bad billing setting stops the process here (the value is read again where used).
  parseBillingConfig(env);
  parseAlertConfig(env);
  const trustProxy = parseTrustProxy(env.TRUST_PROXY);
  const rawCf = env.TRUST_CF_CONNECTING_IP;
  if (rawCf !== undefined && rawCf !== 'true' && rawCf !== 'false') {
    throw new Error(`Environment variable TRUST_CF_CONNECTING_IP must be "true" or "false", got "${rawCf}"`);
  }
  const trustCfConnectingIp = rawCf === 'true';
  if (trustCfConnectingIp) {
    // Any peer in TRUST_PROXY may set the header, so it must list exact container addresses: no hop count, no network.
    const exact = (e: string) => !e.includes('/') || e.endsWith('/32') || e.endsWith('/128');
    if (!Array.isArray(trustProxy) || !trustProxy.every(exact)) {
      throw new Error(
        'TRUST_CF_CONNECTING_IP=true needs TRUST_PROXY to be a list of exact addresses (cloudflared, admin-web); a hop count or a network (CIDR wider than /32) would let any container on it choose the client address',
      );
    }
  }
  return {
    port: intInRange(env, 'ADMIN_API_PORT', 4100, 1, 65535),
    databaseUrl: required(env, 'DATABASE_URL'),
    signingKeysDir: absolutePath(env, 'SIGNING_KEYS_DIR'),
    trustProxy,
    trustCfConnectingIp,
    throttleMultiplier: parseThrottleMultiplier(env),
    silentAfterMinutes: parseSilentAfterMinutes(env),
  };
}
