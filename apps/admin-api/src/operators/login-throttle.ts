import { ExecutionContext, Injectable } from '@nestjs/common';
import { ThrottlerGuard, ThrottlerOptions } from '@nestjs/throttler';
import { DomainError } from '../common/errors';

export const LOGIN_IP_LIMIT = 5;
export const LOGIN_IP_TTL_MS = 60_000;
export const LOGIN_EMAIL_LIMIT = 10;
export const LOGIN_EMAIL_TTL_MS = 15 * 60_000;
export const ACTIVATION_IP_LIMIT = 10;
export const ACTIVATION_IP_TTL_MS = 60_000;

// The bucket key for the email limit: trimmed and lower-cased so that
// "Ana@x.rs" and " ana@x.rs" share a bucket (the column is citext). A request
// with no usable email falls back to its IP so garbage bodies cannot all share
// (and exhaust) one global bucket.
export function emailTracker(req: Record<string, any>): Promise<string> {
  const email = req?.body?.email;
  const key = typeof email === 'string' && email.trim() !== '' ? `email:${email.trim().toLowerCase()}` : `noemail:${req.ip}`;
  return Promise.resolve(key);
}

export function loginThrottlers(
  limits: { ipLimit?: number; emailLimit?: number; activationLimit?: number } = {},
): ThrottlerOptions[] {
  return [
    // Default tracker is req.ip. Behind a reverse proxy this is the proxy's
    // address unless Express "trust proxy" is configured; that is deployment
    // configuration and is deliberately not enabled here (it would let any
    // client spoof X-Forwarded-For to dodge the limit).
    { name: 'ip', ttl: LOGIN_IP_TTL_MS, limit: limits.ipLimit ?? LOGIN_IP_LIMIT },
    { name: 'email', ttl: LOGIN_EMAIL_TTL_MS, limit: limits.emailLimit ?? LOGIN_EMAIL_LIMIT, getTracker: emailTracker },
    // Named so the login guard and the activation guard can each skip the
    // other's bucket (see @SkipThrottle on the two routes).
    { name: 'activation', ttl: ACTIVATION_IP_TTL_MS, limit: limits.activationLimit ?? ACTIVATION_IP_LIMIT },
  ];
}

// Used only on POST /admin/v1/auth/login (never as a global guard), so no
// other route is throttled by it.
@Injectable()
export class LoginThrottlerGuard extends ThrottlerGuard {
  protected async throwThrottlingException(_context: ExecutionContext): Promise<void> {
    throw new DomainError(
      'rate_limited',
      'Previše pokušaja prijave. Pokušajte ponovo za nekoliko minuta.',
      429,
    );
  }
}
