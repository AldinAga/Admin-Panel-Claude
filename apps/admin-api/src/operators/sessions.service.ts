import { createHash, randomBytes } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { and, eq, gt, isNull, lt, or, sql } from 'drizzle-orm';
import { AuditService } from '../audit/audit.service';
import { DomainError } from '../common/errors';
import { parseTotpLockout } from '../config';
import { DB, Db, withTransaction } from '../db/database.module';
import * as schema from '../db/schema';
import { LoginAuditService, LoginFailureReason } from './login-audit';
import { DUMMY_PASSWORD_HASH, verifyPassword } from './password';
import { verifyTotp } from './totp';

// Idle lifetime: moved forward by every renewal.
export const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
// Hard ceiling from login; renewal never extends it, so a stolen token cannot be kept alive forever.
export const SESSION_ABSOLUTE_TTL_MS = 24 * 60 * 60 * 1000;

export interface IssuedSession {
  token: string;
  expiresAt: Date;
  absoluteExpiresAt: Date;
}
// Any valid base32 string: lets the TOTP check run for an unknown email too.
const DUMMY_TOTP_SECRET = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';

export interface AuthenticatedSession {
  sessionId: string;
  operatorId: string;
  totpSecret: string | null;
  permissions: Set<string>;
}

const totpLocked = (seconds: number) =>
  new DomainError('totp_locked', 'Previše pogrešnih TOTP kodova. Provera koda je privremeno zaključana.', 429, seconds);

const hashToken = (token: string): Buffer => createHash('sha256').update(token).digest();

function invalidCredentials(): DomainError {
  // One message for a wrong email, password or code so the response does not
  // tell an attacker which factor was right.
  return new DomainError('invalid_credentials', 'Neispravni pristupni podaci.', 401);
}

@Injectable()
export class SessionsService {
  private readonly lockout = parseTotpLockout(process.env);

  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly loginAudit: LoginAuditService,
    private readonly audit: AuditService,
  ) {}

  // ip is the client address the app already derives (req.ip, trusted-proxy aware); audit only.
  async login(email: unknown, password: unknown, totp: unknown, ip?: string): Promise<IssuedSession> {
    const emailText = typeof email === 'string' ? email.trim() : '';
    // Bound the input: scrypt cost does not grow with length, but a megabyte
    // password still costs memory to receive and normalise.
    const passwordText = typeof password === 'string' && password.length <= 1024 ? password : '';
    const totpText = typeof totp === 'string' ? totp : '';

    const [op] = emailText
      ? await this.db.select().from(schema.operator).where(eq(schema.operator.email, emailText)).limit(1)
      : [];

    // Always spend one scrypt run, even for an unknown email, so response time
    // does not reveal which emails exist. The three checks are all evaluated
    // before any is looked at, for the same reason.
    const passwordOk = await verifyPassword(passwordText, op?.passwordHash ?? DUMMY_PASSWORD_HASH);
    const totpStep = verifyTotp(op?.totpSecret ?? DUMMY_TOTP_SECRET, totpText);
    if (!op || !op.totpSecret || op.status !== 'active' || !passwordOk || totpStep === null) {
      const reason: LoginFailureReason = !op
        ? 'unknown_email'
        : !op.totpSecret || op.status !== 'active'
          ? 'inactive'
          : !passwordOk
            ? 'bad_password'
            : 'bad_totp';
      await this.loginAudit.failure(op?.id ?? null, reason, ip);
      throw invalidCredentials();
    }
    // Claimed only after every other factor passed, so a wrong password cannot
    // burn the real owner's current code.
    if (!(await this.consumeTotpStep(op.id, totpStep))) {
      await this.loginAudit.failure(op.id, 'totp_replay', ip);
      throw invalidCredentials();
    }

    const token = randomBytes(32).toString('base64url');
    const now = Date.now();
    const expiresAt = new Date(now + SESSION_TTL_MS);
    const absoluteExpiresAt = new Date(now + SESSION_ABSOLUTE_TTL_MS);
    await withTransaction(this.db, async (tx) => {
      await tx.insert(schema.operatorSession).values({
        operatorId: op.id,
        tokenHash: hashToken(token),
        expiresAt,
        absoluteExpiresAt,
      });
      await this.loginAudit.success(tx, op.id, ip);
    });
    return { token, expiresAt, absoluteExpiresAt };
  }

  // Swaps a live session for a new one with the same absolute ceiling. The
  // conditional UPDATE is the claim: of two simultaneous renewals with one
  // token only one gets a row back, and a revoked, idle-expired or
  // absolute-expired session gets none. Revoke and insert share a transaction
  // so a failed insert cannot leave the operator with no session at all.
  async refresh(sessionId: string): Promise<IssuedSession> {
    return this.db.transaction(async (tx) => {
      const invalid = () => new DomainError('session_invalid', 'Sesija nije važeća. Prijavite se ponovo.', 401);
      const [owner] = await tx
        .select({ operatorId: schema.operatorSession.operatorId })
        .from(schema.operatorSession)
        .where(eq(schema.operatorSession.id, sessionId));
      if (!owner) throw invalid();
      // Serialises with disabling an operator, which holds FOR UPDATE on this row
      // while revoking sessions: without the lock, the revoke could miss the
      // session inserted below (READ COMMITTED) and leave a disabled operator
      // with a live token that revives on re-enable.
      const locked = await tx
        .select({ id: schema.operator.id })
        .from(schema.operator)
        .where(and(eq(schema.operator.id, owner.operatorId), eq(schema.operator.status, 'active')))
        .for('share');
      if (locked.length !== 1) throw invalid();
      const claimed = await tx
        .update(schema.operatorSession)
        .set({ revokedAt: sql`now()` })
        .where(
          and(
            eq(schema.operatorSession.id, sessionId),
            isNull(schema.operatorSession.revokedAt),
            gt(schema.operatorSession.expiresAt, sql`now()`),
            gt(schema.operatorSession.absoluteExpiresAt, sql`now()`),
          ),
        )
        .returning({
          operatorId: schema.operatorSession.operatorId,
          absoluteExpiresAt: schema.operatorSession.absoluteExpiresAt,
        });
      if (claimed.length !== 1) throw invalid();
      const { operatorId, absoluteExpiresAt } = claimed[0];
      const token = randomBytes(32).toString('base64url');
      const expiresAt = new Date(Math.min(Date.now() + SESSION_TTL_MS, absoluteExpiresAt.getTime()));
      await tx.insert(schema.operatorSession).values({
        operatorId,
        tokenHash: hashToken(token),
        expiresAt,
        absoluteExpiresAt,
      });
      return { token, expiresAt, absoluteExpiresAt };
    });
  }

  // Returns null for anything that is not a currently valid session of an
  // active operator. Deadlines compare against the app clock, while refresh uses
  // the database now(); same host in practice, so any skew is negligible.
  // Allow-list on purpose (status = 'active'), so a status
  // added later is locked out until someone decides otherwise.
  async authenticate(token: string): Promise<AuthenticatedSession | null> {
    const [row] = await this.db
      .select({
        sessionId: schema.operatorSession.id,
        operatorId: schema.operator.id,
        totpSecret: schema.operator.totpSecret,
      })
      .from(schema.operatorSession)
      .innerJoin(schema.operator, eq(schema.operator.id, schema.operatorSession.operatorId))
      .where(
        and(
          eq(schema.operatorSession.tokenHash, hashToken(token)),
          isNull(schema.operatorSession.revokedAt),
          gt(schema.operatorSession.expiresAt, new Date()),
          gt(schema.operatorSession.absoluteExpiresAt, new Date()),
          eq(schema.operator.status, 'active'),
        ),
      )
      .limit(1);
    if (!row) return null;
    return { ...row, permissions: await this.permissionsOf(row.operatorId) };
  }

  // What the operator's roles grant right now. Sessions and automation keys both read it per request, so a role
  // taken away from the operator takes effect on their open sessions and on every key they made.
  async permissionsOf(operatorId: string): Promise<Set<string>> {
    const perms = await this.db
      .selectDistinct({ key: schema.permission.key })
      .from(schema.operatorRole)
      .innerJoin(schema.rolePermission, eq(schema.rolePermission.roleId, schema.operatorRole.roleId))
      .innerJoin(schema.permission, eq(schema.permission.id, schema.rolePermission.permissionId))
      .where(eq(schema.operatorRole.operatorId, operatorId));
    return new Set(perms.map((p) => p.key));
  }

  // Shared by the session guard path and the key path so the second-factor rule has one implementation.
  //
  // Wrong codes are counted per operator in the database (so the count survives a restart and is shared by every
  // process, session and key of that operator): after `failures` misses within the window the operator's TOTP checks
  // are refused for `lockMinutes`, a correct code included, with 429 totp_locked. A missing header is not a guess and
  // is not counted; a repeated (already used) code is not a guess either. A correct code does NOT reset the count,
  // so it cannot be used to buy more guesses; the window ending does.
  async checkFreshTotp(operatorId: string, totpSecret: string | null, header: unknown): Promise<boolean> {
    const locked = await this.totpLockedSeconds(operatorId);
    if (locked > 0) throw totpLocked(locked);
    const step = typeof header === 'string' && totpSecret ? verifyTotp(totpSecret, header) : null;
    if (step === null) {
      if (typeof header === 'string') await this.recordTotpMiss(operatorId);
      return false;
    }
    return this.consumeTotpStep(operatorId, step);
  }

  private async totpLockedSeconds(operatorId: string): Promise<number> {
    const { rows } = await this.db.execute<{ s: number }>(
      sql`SELECT COALESCE(CEIL(GREATEST(EXTRACT(EPOCH FROM (totp_locked_until - now())), 0)), 0)::int AS s FROM operator WHERE id = ${operatorId}`,
    );
    return rows[0]?.s ?? 0;
  }

  // One atomic statement: every SET expression reads the row as locked by this UPDATE, so simultaneous misses count one after the other.
  // Exactly the miss that reaches the limit writes the audit row (the code itself is never recorded).
  private async recordTotpMiss(operatorId: string): Promise<void> {
    const { failures, lockMinutes } = this.lockout;
    const windowSecs = lockMinutes * 60;
    const { rows } = await this.db.execute<{ cnt: number }>(sql`
      UPDATE operator SET
        totp_fail_count = CASE WHEN totp_fail_window_start IS NULL OR totp_fail_window_start < now() - (${windowSecs}::int * interval '1 second')
                               THEN 1 ELSE totp_fail_count + 1 END,
        totp_locked_until = CASE WHEN (CASE WHEN totp_fail_window_start IS NULL OR totp_fail_window_start < now() - (${windowSecs}::int * interval '1 second')
                                            THEN 1 ELSE totp_fail_count + 1 END) >= ${failures}::int
                                 THEN now() + (${windowSecs}::int * interval '1 second') ELSE totp_locked_until END,
        totp_fail_window_start = CASE WHEN totp_fail_window_start IS NULL OR totp_fail_window_start < now() - (${windowSecs}::int * interval '1 second')
                                      THEN now() ELSE totp_fail_window_start END
      WHERE id = ${operatorId}
      RETURNING totp_fail_count AS cnt`);
    if (rows[0]?.cnt === failures) {
      await withTransaction(this.db, (tx) =>
        this.audit.record(tx, {
          actorType: 'system',
          actorId: null,
          action: 'operator.totp_locked',
          entityType: 'operator',
          entityId: operatorId,
          before: null,
          after: { failures, lockMinutes },
        }),
      );
    }
  }

  // Replay guard: the UPDATE itself is the check. It succeeds only if this
  // step is newer than the last one used, so a repeated code, an older code,
  // or two simultaneous uses of one code yield no row for all but one caller.
  async consumeTotpStep(operatorId: string, step: number): Promise<boolean> {
    const rows = await this.db
      .update(schema.operator)
      .set({ totpLastStep: step })
      .where(
        and(
          eq(schema.operator.id, operatorId),
          or(isNull(schema.operator.totpLastStep), lt(schema.operator.totpLastStep, step)),
        ),
      )
      .returning({ id: schema.operator.id });
    return rows.length === 1;
  }

  // Conditional on the session still being live; a second logout is a no-op.
  async revoke(sessionId: string): Promise<void> {
    await this.db
      .update(schema.operatorSession)
      .set({ revokedAt: sql`now()` })
      .where(and(eq(schema.operatorSession.id, sessionId), isNull(schema.operatorSession.revokedAt)));
  }
}
