import { createHash, randomBytes } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { and, eq, gt, isNull, lt, or, sql } from 'drizzle-orm';
import { AuditService } from '../audit/audit.service';
import { DomainError } from '../common/errors';
import { parseTotpLockout } from '../config';
import { DB, Db, Tx, withTransaction } from '../db/database.module';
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

const keyRevoked = () => new DomainError('api_key_invalid', 'Ključ nije važeći.', 401);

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
    const stale = await withTransaction(this.db, async (tx) => {
      // FOR SHARE conflicts with the FOR UPDATE of reset-totp.js: a reset that
      // committed after we read the operator is seen here (the secret or the
      // password differs) and the session is not written, so it cannot outlive
      // the revocation the reset just did. A reset that starts later waits for us.
      const [cur] = await tx
        .select({ secret: schema.operator.totpSecret, hash: schema.operator.passwordHash, status: schema.operator.status })
        .from(schema.operator)
        .where(eq(schema.operator.id, op.id))
        .for('share');
      if (!cur || cur.status !== 'active' || cur.secret !== op.totpSecret || cur.hash !== op.passwordHash) return true;
      await tx.insert(schema.operatorSession).values({
        operatorId: op.id,
        tokenHash: hashToken(token),
        expiresAt,
        absoluteExpiresAt,
      });
      await this.loginAudit.success(tx, op.id, ip);
      return false;
    });
    if (stale) {
      await this.loginAudit.failure(op.id, 'bad_totp', ip);
      throw invalidCredentials();
    }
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
  // Inside a transaction pass `tx`, so the read does not take a second pool connection while the first one is held.
  async permissionsOf(operatorId: string, conn: Db | Tx = this.db): Promise<Set<string>> {
    const perms = await conn
      .selectDistinct({ key: schema.permission.key })
      .from(schema.operatorRole)
      .innerJoin(schema.rolePermission, eq(schema.rolePermission.roleId, schema.operatorRole.roleId))
      .innerJoin(schema.permission, eq(schema.permission.id, schema.rolePermission.permissionId))
      .where(eq(schema.operatorRole.operatorId, operatorId));
    return new Set(perms.map((p) => p.key));
  }

  // Second-factor check of a SESSION. Wrong codes are counted per operator in the database (shared by every process, and
  // it survives a restart): the `failures`-th miss within the window locks the operator's session TOTP checks for
  // `lockMinutes`. Both the miss and the use of a correct code are ONE conditional UPDATE that also tests the lock, so a
  // burst of parallel requests cannot slip a correct code past a lock that was set a moment earlier. A correct code that
  // is refused because of the lock gets the same answer as a wrong one (totp_locked while locked). A missing header and
  // a reused code are not guesses and are not counted; a correct code does not reset the count.
  async checkFreshTotp(operatorId: string, totpSecret: string | null, header: unknown, ip?: string): Promise<boolean> {
    if (typeof header !== 'string') return false;
    const step = totpSecret ? verifyTotp(totpSecret, header) : null;
    if (step !== null) {
      const { rows } = await this.db.execute(sql`
        UPDATE operator SET totp_last_step = ${step}
        WHERE id = ${operatorId}
          AND (totp_last_step IS NULL OR totp_last_step < ${step})
          AND (totp_locked_until IS NULL OR totp_locked_until <= now())
        RETURNING id`);
      if (rows.length > 0) return true;
      // Not consumed: either a reused code or a lock that has just been set.
      const left = await this.totpLockedSeconds(operatorId);
      if (left > 0) throw totpLocked(left);
      return false;
    }
    const { failures, lockMinutes } = this.lockout;
    const windowSecs = lockMinutes * 60;
    const expired = sql`(totp_fail_window_start IS NULL OR totp_fail_window_start < now() - (${windowSecs}::int * interval '1 second'))`;
    const { rows } = await this.db.execute<{ cnt: number }>(sql`
      UPDATE operator SET
        totp_fail_count = CASE WHEN ${expired} THEN 1 ELSE totp_fail_count + 1 END,
        totp_locked_until = CASE WHEN (CASE WHEN ${expired} THEN 1 ELSE totp_fail_count + 1 END) >= ${failures}::int
                                 THEN now() + (${windowSecs}::int * interval '1 second') ELSE totp_locked_until END,
        totp_fail_window_start = CASE WHEN ${expired} THEN now() ELSE totp_fail_window_start END
      WHERE id = ${operatorId} AND (totp_locked_until IS NULL OR totp_locked_until <= now())
      RETURNING totp_fail_count AS cnt`);
    if (rows.length === 0) throw totpLocked(Math.max(await this.totpLockedSeconds(operatorId), 1));
    if (rows[0].cnt === failures) {
      await withTransaction(this.db, (tx) =>
        this.audit.record(tx, {
          actorType: 'system',
          actorId: null,
          action: 'operator.totp_locked',
          entityType: 'operator',
          entityId: operatorId,
          before: null,
          after: { failures, lockMinutes },
          // The address that made the locking miss: who to look at, since the operator is not the one guessing.
          ip,
        }),
      );
    }
    return false;
  }

  // Second-factor check of an API KEY. Misses are counted ON THE KEY (api_key.totp_fail_count, for the key's whole life:
  // neither the window nor a correct code resets it) and the `failures`-th miss revokes the key. The operator is never
  // locked by a key, so whoever holds a stolen key cannot keep the owner from revoking it. A correct code is consumed
  // by one UPDATE that also requires the key not to be revoked.
  async checkKeyTotp(keyId: string, operatorId: string, totpSecret: string | null, header: unknown, ip?: string): Promise<boolean> {
    if (typeof header !== 'string') return false;
    const step = totpSecret ? verifyTotp(totpSecret, header) : null;
    if (step !== null) {
      const { rows } = await this.db.execute(sql`
        UPDATE operator SET totp_last_step = ${step}
        WHERE id = ${operatorId}
          AND (totp_last_step IS NULL OR totp_last_step < ${step})
          AND EXISTS (SELECT 1 FROM api_key WHERE id = ${keyId} AND revoked_at IS NULL)
        RETURNING id`);
      if (rows.length > 0) return true;
      const { rows: k } = await this.db.execute(sql`SELECT 1 FROM api_key WHERE id = ${keyId} AND revoked_at IS NULL`);
      if (k.length === 0) throw keyRevoked();
      return false;
    }
    const { failures } = this.lockout;
    const { rows } = await this.db.execute<{ cnt: number }>(sql`
      UPDATE api_key SET
        totp_fail_count = totp_fail_count + 1,
        revoked_at = CASE WHEN totp_fail_count + 1 >= ${failures}::int THEN now() ELSE revoked_at END
      WHERE id = ${keyId} AND revoked_at IS NULL
      RETURNING totp_fail_count AS cnt`);
    if (rows.length === 0) throw keyRevoked();
    if (rows[0].cnt === failures) {
      await withTransaction(this.db, (tx) =>
        this.audit.record(tx, {
          actorType: 'operator',
          actorId: operatorId,
          action: 'api_key.revoked_totp_failures',
          entityType: 'api_key',
          entityId: keyId,
          before: null,
          after: { failures },
          ip,
        }),
      );
    }
    return false;
  }

  private async totpLockedSeconds(operatorId: string): Promise<number> {
    const { rows } = await this.db.execute<{ s: number }>(
      sql`SELECT COALESCE(CEIL(GREATEST(EXTRACT(EPOCH FROM (totp_locked_until - now())), 0)), 0)::int AS s FROM operator WHERE id = ${operatorId}`,
    );
    return rows[0]?.s ?? 0;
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
