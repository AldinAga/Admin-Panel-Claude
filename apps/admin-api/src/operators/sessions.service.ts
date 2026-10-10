import { createHash, randomBytes } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { and, eq, gt, isNull, lt, or, sql } from 'drizzle-orm';
import { DomainError } from '../common/errors';
import { DB, Db } from '../db/database.module';
import * as schema from '../db/schema';
import { DUMMY_PASSWORD_HASH, verifyPassword } from './password';
import { verifyTotp } from './totp';

export const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
// Any valid base32 string: lets the TOTP check run for an unknown email too.
const DUMMY_TOTP_SECRET = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';

export interface AuthenticatedSession {
  sessionId: string;
  operatorId: string;
  totpSecret: string | null;
  permissions: Set<string>;
}

const hashToken = (token: string): Buffer => createHash('sha256').update(token).digest();

function invalidCredentials(): DomainError {
  // One message for a wrong email, password or code so the response does not
  // tell an attacker which factor was right.
  return new DomainError('invalid_credentials', 'Neispravni pristupni podaci.', 401);
}

@Injectable()
export class SessionsService {
  constructor(@Inject(DB) private readonly db: Db) {}

  async login(email: unknown, password: unknown, totp: unknown): Promise<{ token: string; expiresAt: Date }> {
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
      throw invalidCredentials();
    }
    // Claimed only after every other factor passed, so a wrong password cannot
    // burn the real owner's current code.
    if (!(await this.consumeTotpStep(op.id, totpStep))) throw invalidCredentials();

    const token = randomBytes(32).toString('base64url');
    const expiresAt = new Date(Date.now() + SESSION_TTL_MS);
    await this.db.insert(schema.operatorSession).values({
      operatorId: op.id,
      tokenHash: hashToken(token),
      expiresAt,
    });
    return { token, expiresAt };
  }

  // Returns null for anything that is not a currently valid session of an
  // active operator. Allow-list on purpose (status = 'active'), so a status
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
          eq(schema.operator.status, 'active'),
        ),
      )
      .limit(1);
    if (!row) return null;

    const perms = await this.db
      .selectDistinct({ key: schema.permission.key })
      .from(schema.operatorRole)
      .innerJoin(schema.rolePermission, eq(schema.rolePermission.roleId, schema.operatorRole.roleId))
      .innerJoin(schema.permission, eq(schema.permission.id, schema.rolePermission.permissionId))
      .where(eq(schema.operatorRole.operatorId, row.operatorId));
    return { ...row, permissions: new Set(perms.map((p) => p.key)) };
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
