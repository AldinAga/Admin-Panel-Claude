import { Inject, Injectable, Logger } from '@nestjs/common';
import { AuditService } from '../audit/audit.service';
import { safeErrorText } from '../common/errors';
import { DB, Db, Tx, withTransaction } from '../db/database.module';

const logger = new Logger('LoginAudit');

// Why a login was refused. The HTTP answer stays one generic 401; this is for the audit trail only.
export type LoginFailureReason = 'unknown_email' | 'inactive' | 'bad_password' | 'bad_totp' | 'totp_replay';

export const LOGIN_ACTIONS = {
  success: 'operator.login',
  failed: 'operator.login_failed',
  throttled: 'operator.login_throttled',
} as const;

// Cap on remembered throttle windows; entries also expire with their window.
const MAX_THROTTLE_KEYS = 10_000;

// Audit rows for the operator login. They carry an operator id (when the email matched), a reason code and the
// client address, and nothing the caller typed: the submitted email of an unknown account can be a password
// pasted into the wrong field, and the audit table is append-only, so it could never be scrubbed afterwards.
@Injectable()
export class LoginAuditService {
  // Throttle key (a hash, see NamedThrottlerGuard.generateKey) -> when its block window ends.
  // In memory like the throttle counters themselves, so both reset together on a restart.
  private readonly throttledUntil = new Map<string, number>();

  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly audit: AuditService,
  ) {}

  // Inside the transaction that creates the session: no session without its record.
  async success(tx: Tx, operatorId: string, ip: string | undefined): Promise<void> {
    await this.audit.record(tx, {
      actorType: 'operator',
      actorId: operatorId,
      action: LOGIN_ACTIONS.success,
      entityType: 'operator',
      entityId: operatorId,
      before: null,
      after: null,
      ip,
    });
  }

  // Best effort: a failing audit write must not turn a 401 into a 500 (or show a different timing for it).
  // The actor is 'system' on purpose: whoever typed the credentials is not the operator they were typed for.
  async failure(operatorId: string | null, reason: LoginFailureReason, ip: string | undefined): Promise<void> {
    await this.safely(LOGIN_ACTIONS.failed, operatorId, { reason }, ip);
  }

  // One row per throttle window, not one per refused request: a flood of 429s must not become a flood of rows.
  async throttled(key: string, windowMs: number, limit: number, ip: string | undefined): Promise<void> {
    const now = Date.now();
    if ((this.throttledUntil.get(key) ?? 0) > now) return;
    if (this.throttledUntil.size >= MAX_THROTTLE_KEYS) {
      for (const [k, until] of this.throttledUntil) if (until <= now) this.throttledUntil.delete(k);
      if (this.throttledUntil.size >= MAX_THROTTLE_KEYS) this.throttledUntil.clear();
    }
    this.throttledUntil.set(key, now + windowMs);
    await this.safely(LOGIN_ACTIONS.throttled, null, { limit, windowSeconds: Math.round(windowMs / 1000) }, ip);
  }

  private async safely(action: string, operatorId: string | null, after: Record<string, unknown>, ip: string | undefined): Promise<void> {
    try {
      await withTransaction(this.db, (tx) =>
        this.audit.record(tx, { actorType: 'system', actorId: null, action, entityType: 'operator', entityId: operatorId, before: null, after, ip }),
      );
    } catch (err) {
      logger.error(`Audit row ${action} not written: ${safeErrorText(err)}`);
    }
  }
}
