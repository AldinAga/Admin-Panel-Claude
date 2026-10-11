import { Inject, Injectable } from '@nestjs/common';
import { and, eq, inArray, isNull, ne, sql } from 'drizzle-orm';
import { AuditService } from '../audit/audit.service';
import { DomainError } from '../common/errors';
import { rejectUnknownFields } from '../common/validation';
import { DB, Db, Tx, withTransaction } from '../db/database.module';
import * as schema from '../db/schema';
import { hashPassword } from './password';
import { newTotpSecret, otpauthUri } from './totp';

export interface OperatorView {
  id: string;
  email: string;
  name: string;
  status: string;
  roles: string[];
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const MIN_PASSWORD_LENGTH = 12;

// Who is making the change and from where; passed explicitly by the controller
// so the service never reaches for request state of its own.
export interface Actor {
  id: string;
  ip?: string;
}

// Audit snapshots are built from this allow-list of fields on purpose: copying
// the operator row would put password_hash and totp_secret into a table that
// is append-only and can never be scrubbed afterwards.
function auditView(v: { email: string; name: string; status: string; roles: string[] }) {
  return { email: v.email, name: v.name, status: v.status, roles: [...v.roles].sort() };
}

const invalid = (message: string) => new DomainError('validation_error', message, 400);

function isUniqueViolation(err: unknown): boolean {
  // Drizzle wraps driver errors; the SQLSTATE lives on the error or its cause.
  const e = err as { code?: string; cause?: { code?: string } };
  return e?.code === '23505' || e?.cause?.code === '23505';
}

function parseRoles(value: unknown): string[] {
  if (!Array.isArray(value) || value.length === 0 || value.some((r) => typeof r !== 'string')) {
    throw invalid('Uloge moraju biti neprazna lista.');
  }
  return [...new Set(value as string[])];
}

@Injectable()
export class OperatorsService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly audit: AuditService,
  ) {}

  async create(body: unknown, actor: Actor): Promise<OperatorView & { otpauthUri: string }> {
    const b = (typeof body === 'object' && body !== null ? body : {}) as Record<string, unknown>;
    rejectUnknownFields(b, ['email', 'name', 'password', 'roles']);
    const email = typeof b.email === 'string' ? b.email.trim() : '';
    const name = typeof b.name === 'string' ? b.name.trim() : '';
    const password = typeof b.password === 'string' ? b.password : '';
    if (email.length > 254 || !EMAIL.test(email)) throw invalid('Email adresa nije ispravna.');
    if (!name || name.length > 200) throw invalid('Ime je obavezno.');
    if (password.length < MIN_PASSWORD_LENGTH || password.length > 1024) {
      throw invalid(`Lozinka mora imati najmanje ${MIN_PASSWORD_LENGTH} karaktera.`);
    }
    const roles = parseRoles(b.roles);

    const passwordHash = await hashPassword(password);
    const totpSecret = newTotpSecret();
    try {
      const created = await withTransaction(this.db, async (tx) => {
        const roleRows = await this.resolveRoles(tx, roles);
        const [op] = await tx
          .insert(schema.operator)
          .values({ email, displayName: name, passwordHash, totpSecret })
          .returning({ id: schema.operator.id, status: schema.operator.status });
        await tx.insert(schema.operatorRole).values(roleRows.map((r) => ({ operatorId: op.id, roleId: r.id })));
        await this.audit.record(tx, {
          actorType: 'operator',
          actorId: actor.id,
          action: 'operator.create',
          entityType: 'operator',
          entityId: op.id,
          before: null,
          after: auditView({ email, name, status: op.status, roles }),
          ip: actor.ip,
        });
        return op;
      });
      return { id: created.id, email, name, status: created.status, roles, otpauthUri: otpauthUri(totpSecret, email) };
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw new DomainError('email_taken', 'Operater sa ovom email adresom već postoji.', 409);
      }
      throw err;
    }
  }

  async patch(id: string, body: unknown, actor: Actor): Promise<OperatorView> {
    const b = (typeof body === 'object' && body !== null ? body : {}) as Record<string, unknown>;
    rejectUnknownFields(b, ['roles', 'status']);
    const wantsRoles = b.roles !== undefined;
    const wantsStatus = b.status !== undefined;
    if (!wantsRoles && !wantsStatus) throw invalid('Navedite uloge ili status.');
    const roles = wantsRoles ? parseRoles(b.roles) : undefined;
    if (wantsStatus && b.status !== 'active' && b.status !== 'disabled') {
      throw invalid('Status mora biti "active" ili "disabled".');
    }
    const status = wantsStatus ? (b.status as 'active' | 'disabled') : undefined;
    if (!UUID.test(id)) throw this.notFound();

    return withTransaction(this.db, async (tx) => {
      // Serialises every change that could affect who the owners are. The
      // owner count is read AFTER this lock is held, in a fresh statement, so
      // two owners demoting each other at once cannot both see "another owner
      // exists". NO KEY UPDATE does not block the FK checks of plain inserts.
      await tx.execute(sql`SELECT id FROM role WHERE key = 'owner' FOR NO KEY UPDATE`);

      const [target] = await tx.select().from(schema.operator).where(eq(schema.operator.id, id)).for('update');
      if (!target) throw this.notFound();
      const currentRoles = await this.roleKeys(tx, id);

      const newRoles = roles ?? currentRoles;
      const newStatus = status ?? target.status;
      const wasActiveOwner = target.status === 'active' && currentRoles.includes('owner');
      const willBeActiveOwner = newStatus === 'active' && newRoles.includes('owner');
      // Validate the requested roles before judging the owner rule, so an unknown
      // role is a 400 whatever the owner situation is.
      const roleRows = roles !== undefined ? await this.resolveRoles(tx, roles) : undefined;
      if (wasActiveOwner && !willBeActiveOwner) {
        const others = await tx
          .select({ n: sql<number>`count(*)::int` })
          .from(schema.operatorRole)
          .innerJoin(schema.role, eq(schema.role.id, schema.operatorRole.roleId))
          .innerJoin(schema.operator, eq(schema.operator.id, schema.operatorRole.operatorId))
          .where(and(eq(schema.role.key, 'owner'), eq(schema.operator.status, 'active'), ne(schema.operator.id, id)));
        if (others[0].n === 0) {
          throw new DomainError('last_owner', 'Ne možete ukloniti poslednjeg aktivnog vlasnika.', 409);
        }
      }

      if (roleRows !== undefined) {
        await tx.delete(schema.operatorRole).where(eq(schema.operatorRole.operatorId, id));
        await tx.insert(schema.operatorRole).values(roleRows.map((r) => ({ operatorId: id, roleId: r.id })));
      }
      if (status !== undefined && status !== target.status) {
        await tx.update(schema.operator).set({ status }).where(eq(schema.operator.id, id));
        // Disabling must end every live session in the same transaction; the
        // guard's status check alone would let re-enabling revive old tokens.
        if (status === 'disabled') {
          await tx
            .update(schema.operatorSession)
            .set({ revokedAt: sql`now()` })
            .where(and(eq(schema.operatorSession.operatorId, id), isNull(schema.operatorSession.revokedAt)));
        }
      }
      const before = auditView({
        email: target.email,
        name: target.displayName,
        status: target.status,
        roles: currentRoles,
      });
      const after = auditView({ email: target.email, name: target.displayName, status: newStatus, roles: newRoles });
      // A request that changes nothing is not a state change and leaves no event.
      if (JSON.stringify(before) !== JSON.stringify(after)) {
        await this.audit.record(tx, {
          actorType: 'operator',
          actorId: actor.id,
          action: 'operator.update',
          entityType: 'operator',
          entityId: id,
          before,
          after,
          ip: actor.ip,
        });
      }
      return { id, email: target.email, name: target.displayName, status: newStatus, roles: newRoles };
    });
  }

  private notFound(): DomainError {
    return new DomainError('operator_not_found', 'Operater nije pronađen.', 404);
  }

  private async resolveRoles(tx: Tx, keys: string[]): Promise<Array<{ id: string; key: string }>> {
    const rows = await tx
      .select({ id: schema.role.id, key: schema.role.key })
      .from(schema.role)
      .where(inArray(schema.role.key, keys));
    if (rows.length !== keys.length) throw invalid('Nepoznata uloga.');
    return rows;
  }

  private async roleKeys(tx: Tx, operatorId: string): Promise<string[]> {
    const rows = await tx
      .select({ key: schema.role.key })
      .from(schema.operatorRole)
      .innerJoin(schema.role, eq(schema.role.id, schema.operatorRole.roleId))
      .where(eq(schema.operatorRole.operatorId, operatorId));
    return rows.map((r) => r.key);
  }
}
