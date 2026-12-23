import { ExecutionContext, Injectable } from '@nestjs/common';
import { ThrottlerGuard, ThrottlerLimitDetail } from '@nestjs/throttler';
import { createHash } from 'node:crypto';
import { ipBucket } from './client-ip';
import { DomainError } from './errors';
import { UUID } from './validation';

// One named throttler per surface. They all live in the single options list the
// ThrottlerModule is configured with (see loginThrottlers), so the guards below
// each select only their own names instead of every guard counting against
// every bucket.
export const THROTTLER = {
  loginIp: 'ip',
  loginEmail: 'email',
  activation: 'activation',
  installation: 'installation',
  installationIp: 'installation-ip',
  keys: 'keys',
  hosted: 'hosted',
  hostedIp: 'hosted-ip',
  publisher: 'publisher',
  publisherIp: 'publisher-ip',
  crash: 'crash',
} as const;

export const INSTALLATION_LIMIT = 120;
export const KEYS_LIMIT = 60;
export const HOSTED_LIMIT = 600;
export const PUBLISHER_LIMIT = 60;
export const CRASH_REPORT_LIMIT = 30;
// Per-address backstop on the three surfaces whose main bucket is keyed on a value
// the caller chooses (an installation id, a bearer token): rotating those mints
// a fresh bucket per request, so only the address bounds the total.
export const V1_IP_BACKSTOP_LIMIT = 600;
export const V1_TTL_MS = 60_000;

const BEARER = /^Bearer (pk_[A-Za-z0-9_-]{43})$/;

// Runs BEFORE InstallationAuthGuard, so the bucket can only be derived from
// bytes the caller merely claims. A syntactically valid uuid names a bucket
// (lower-cased so one id cannot be spelled two ways); anything else, including
// a missing header, falls back to the client address, so junk cannot mint an
// unlimited supply of fresh buckets.
// Accepted limit (review M7): anyone who knows an installation id can use up its
// bucket with unsigned requests, which can delay that installation's heartbeats,
// target delivery and crash intake. Only the per-IP backstop bounds it; moving the
// bucket after authentication would be the upgrade.
export function installationTracker(req: Record<string, any>): Promise<string> {
  const raw = req?.headers?.['x-installation-id'];
  if (typeof raw === 'string' && UUID.test(raw)) return Promise.resolve(`installation:${raw.toLowerCase()}`);
  return Promise.resolve(`ip:${ipBucket(req.ip)}`);
}

// The bucket is the SHA-256 of the bearer token, never the token itself, so the
// in-memory counter (and anything that ever prints its keys) holds no
// credential. Only a well-formed token gets its own bucket; the rest share the
// caller's address bucket.
export function tokenTracker(req: Record<string, any>): Promise<string> {
  const match = BEARER.exec(typeof req?.headers?.authorization === 'string' ? req.headers.authorization : '');
  if (match) return Promise.resolve(`token:${createHash('sha256').update(match[1]).digest('hex')}`);
  return Promise.resolve(`ip:${ipBucket(req.ip)}`);
}

// A guard that applies only the throttlers it names. ThrottlerGuard otherwise
// counts a request against EVERY configured throttler unless the route opts out
// of each one with @SkipThrottle, which means adding a throttler silently adds
// a limit to every guarded route. Failing at start-up when a name is not
// configured keeps a typo from turning a guard into a no-op.
export abstract class NamedThrottlerGuard extends ThrottlerGuard {
  protected abstract readonly throttlerNames: readonly string[];
  protected abstract readonly message: string;

  async onModuleInit(): Promise<void> {
    await super.onModuleInit();
    const mine = this.throttlers.filter((t) => this.throttlerNames.includes(t.name ?? 'default'));
    if (mine.length !== this.throttlerNames.length) {
      throw new Error(`${this.constructor.name}: throttlers ${this.throttlerNames.join(', ')} are not all configured`);
    }
    this.throttlers = mine;
  }

  // Default (address) tracker: IPv6 collapses to its /64, see ipBucket.
  protected async getTracker(req: Record<string, any>): Promise<string> {
    return ipBucket(req.ip);
  }

  // Not per route: license and heartbeat (and the two hosted routes) count
  // against ONE bucket per caller, which the default key (it includes the
  // handler name) would split in two.
  protected generateKey(_context: ExecutionContext, suffix: string, name: string): string {
    return createHash('sha256').update(`${name}:${suffix}`).digest('hex');
  }

  // Hook for a guard that records refusals; must not throw (the 429 below is the answer either way).
  protected async onBlocked(_context: ExecutionContext, _detail: ThrottlerLimitDetail): Promise<void> {}

  protected async throwThrottlingException(context: ExecutionContext, detail: ThrottlerLimitDetail): Promise<void> {
    await this.onBlocked(context, detail);
    throw new DomainError('rate_limited', this.message, 429);
  }
}

const V1_MESSAGE = 'Previše zahteva. Pokušajte ponovo za minut.';

@Injectable()
export class InstallationThrottlerGuard extends NamedThrottlerGuard {
  protected readonly throttlerNames = [THROTTLER.installation, THROTTLER.installationIp];
  protected readonly message = V1_MESSAGE;
}

@Injectable()
export class KeysThrottlerGuard extends NamedThrottlerGuard {
  protected readonly throttlerNames = [THROTTLER.keys];
  protected readonly message = V1_MESSAGE;
}

@Injectable()
export class HostedThrottlerGuard extends NamedThrottlerGuard {
  protected readonly throttlerNames = [THROTTLER.hosted, THROTTLER.hostedIp];
  protected readonly message = V1_MESSAGE;
}

@Injectable()
export class PublisherThrottlerGuard extends NamedThrottlerGuard {
  protected readonly throttlerNames = [THROTTLER.publisher, THROTTLER.publisherIp];
  protected readonly message = V1_MESSAGE;
}

// Crash reports get their own per-installation bucket (a crash loop must not
// starve heartbeats), but share the installation IP backstop on purpose.
@Injectable()
export class CrashReportThrottlerGuard extends NamedThrottlerGuard {
  protected readonly throttlerNames = [THROTTLER.crash, THROTTLER.installationIp];
  protected readonly message = V1_MESSAGE;
}
