import { ExecutionContext, Inject, Injectable } from '@nestjs/common';
import { ThrottlerLimitDetail, ThrottlerOptions } from '@nestjs/throttler';
import { LoginAuditService } from './login-audit';
import {
  ACTIVATION_IP_LIMIT,
  ACTIVATION_IP_TTL_MS,
  LOGIN_EMAIL_LIMIT,
  LOGIN_EMAIL_TTL_MS,
  LOGIN_IP_LIMIT,
  LOGIN_IP_TTL_MS,
} from './login-limits';
import { ipBucket } from '../common/client-ip';
import {
  CRASH_REPORT_LIMIT,
  HOSTED_LIMIT,
  INSTALLATION_LIMIT,
  installationTracker,
  KEYS_LIMIT,
  NamedThrottlerGuard,
  PUBLISHER_LIMIT,
  V1_IP_BACKSTOP_LIMIT,
  THROTTLER,
  tokenTracker,
  V1_TTL_MS,
} from '../common/rate-limit';

// The numbers live in login-limits.ts (no framework imports, so the worker can use them); re-exported here for the API.
export {
  ACTIVATION_IP_LIMIT,
  ACTIVATION_IP_TTL_MS,
  LOGIN_EMAIL_LIMIT,
  LOGIN_EMAIL_TTL_MS,
  LOGIN_IP_LIMIT,
  LOGIN_IP_TTL_MS,
};

// The bucket key for the email limit: trimmed and lower-cased so that
// "Ana@x.rs" and " ana@x.rs" share a bucket (the column is citext). A request
// with no usable email falls back to its IP so garbage bodies cannot all share
// (and exhaust) one global bucket.
export function emailTracker(req: Record<string, any>): Promise<string> {
  const email = req?.body?.email;
  const key = typeof email === 'string' && email.trim() !== '' ? `email:${email.trim().toLowerCase()}` : `noemail:${ipBucket(req.ip)}`;
  return Promise.resolve(key);
}

export interface ThrottleLimits {
  ipLimit?: number;
  emailLimit?: number;
  activationLimit?: number;
  installationLimit?: number;
  keysLimit?: number;
  hostedLimit?: number;
  publisherLimit?: number;
  installationIpLimit?: number;
  hostedIpLimit?: number;
  publisherIpLimit?: number;
  crashLimit?: number;
  // Test-only (THROTTLE_MULTIPLIER): scales every limit below, defaults included.
  multiplier?: number;
}

// Every named throttler of the API, in one list because ThrottlerModule is
// configured once. Which routes count against which name is decided by the
// guard on the route (NamedThrottlerGuard), not by @SkipThrottle.
export function loginThrottlers(limits: ThrottleLimits = {}): ThrottlerOptions[] {
  const m = limits.multiplier ?? 1;
  return [
    // Default tracker is req.ip. Behind a reverse proxy this is the proxy's
    // address unless TRUST_PROXY is configured (see parseTrustProxy); it is off
    // by default because turning it on lets any client choose its bucket with
    // X-Forwarded-For when the API is reachable without the proxy.
    { name: THROTTLER.loginIp, ttl: LOGIN_IP_TTL_MS, limit: (limits.ipLimit ?? LOGIN_IP_LIMIT) * m },
    { name: THROTTLER.loginEmail, ttl: LOGIN_EMAIL_TTL_MS, limit: (limits.emailLimit ?? LOGIN_EMAIL_LIMIT) * m, getTracker: emailTracker },
    { name: THROTTLER.activation, ttl: ACTIVATION_IP_TTL_MS, limit: (limits.activationLimit ?? ACTIVATION_IP_LIMIT) * m },
    // /v1 surfaces. Limits are per minute and generous for legitimate use
    // (an installation polls about once an hour; a hosted service a few times a
    // minute) while still stopping a flood from filling the database.
    { name: THROTTLER.installation, ttl: V1_TTL_MS, limit: (limits.installationLimit ?? INSTALLATION_LIMIT) * m, getTracker: installationTracker },
    // Backstops keyed on the address (default tracker). Behind a proxy they too
    // depend on TRUST_PROXY.
    { name: THROTTLER.installationIp, ttl: V1_TTL_MS, limit: (limits.installationIpLimit ?? V1_IP_BACKSTOP_LIMIT) * m },
    { name: THROTTLER.hostedIp, ttl: V1_TTL_MS, limit: (limits.hostedIpLimit ?? V1_IP_BACKSTOP_LIMIT) * m },
    { name: THROTTLER.publisherIp, ttl: V1_TTL_MS, limit: (limits.publisherIpLimit ?? V1_IP_BACKSTOP_LIMIT) * m },
    { name: THROTTLER.crash, ttl: V1_TTL_MS, limit: (limits.crashLimit ?? CRASH_REPORT_LIMIT) * m, getTracker: installationTracker },
    { name: THROTTLER.keys, ttl: V1_TTL_MS, limit: (limits.keysLimit ?? KEYS_LIMIT) * m },
    { name: THROTTLER.hosted, ttl: V1_TTL_MS, limit: (limits.hostedLimit ?? HOSTED_LIMIT) * m, getTracker: tokenTracker },
    { name: THROTTLER.publisher, ttl: V1_TTL_MS, limit: (limits.publisherLimit ?? PUBLISHER_LIMIT) * m, getTracker: tokenTracker },
  ];
}

// Used only on POST /admin/v1/auth/login (never as a global guard), so no
// other route is throttled by it.
@Injectable()
export class LoginThrottlerGuard extends NamedThrottlerGuard {
  protected readonly throttlerNames = [THROTTLER.loginIp, THROTTLER.loginEmail];
  protected readonly message = 'Previše pokušaja prijave. Pokušajte ponovo za nekoliko minuta.';

  // Property injection: the throttler base class owns the constructor.
  @Inject(LoginAuditService) private readonly loginAudit!: LoginAuditService;

  // One audit row per block window (see LoginAuditService.throttled); nothing from the request body is kept.
  protected async onBlocked(context: ExecutionContext, detail: ThrottlerLimitDetail): Promise<void> {
    const ip: string | undefined = context.switchToHttp().getRequest().ip;
    await this.loginAudit.throttled(detail.key, Math.max(detail.timeToBlockExpire, 1) * 1000, detail.limit, ip);
  }
}
