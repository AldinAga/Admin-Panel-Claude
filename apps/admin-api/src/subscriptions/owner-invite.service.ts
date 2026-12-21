import { Inject, Injectable } from '@nestjs/common';
import { and, desc, eq, isNull, sql } from 'drizzle-orm';
import { timingSafeEqual } from 'node:crypto';
import { AuditService } from '../audit/audit.service';
import { DomainError } from '../common/errors';
import {
  asRecord,
  rejectUnknownFields,
  requiredText,
  rethrowConstraintViolation,
  unprocessable,
  UUID,
} from '../common/validation';
import { DB, Db, withTransaction } from '../db/database.module';
import * as schema from '../db/schema';
import { hashCode, newActivationCode } from '../installations/activation-code';
import { Actor } from '../operators/operators.service';
import { periodEnded } from './period-ended';

// 12 characters from the 31-symbol activation alphabet = ~59 bits. The invite
// is the only credential between the public internet and a restaurant's owner
// account, and it is typed by a person, so it is longer than an activation code.
export const INVITE_CODE_LENGTH = 12;
// Same 72 h window as an activation code. Computed by the database (now() +
// interval) so an application/database clock difference cannot shift it.
export const INVITE_TTL_HOURS = 72;
// Wrong (code, email) pairs tolerated per invite; the fifth voids it.
export const MAX_FAILED_ATTEMPTS = 5;

// Allow-list, as for installations: an invite is for a customer who is being
// onboarded, not for a cancelled, suspended or past_due one.
const LIVE_STATUSES = ['trial', 'active'];

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export interface IssuedOwnerInvite {
  // Shown exactly once: only its hash is stored.
  code: string;
  expiresAt: string;
}

// Deliberately without the code hash: an unsalted hash of a 12-character code
// can be brute-forced offline, which would bypass the attempt limit. The child
// proves the code by sending it to claim(), where the server compares it.
export interface OwnerInviteView {
  email: string;
  expiresAt: string;
  usedAt: string | null;
}

const inviteNotFound = () => new DomainError('invite_not_found', 'Pozivnica nije pronađena.', 404);
const subscriptionNotFound = () => new DomainError('subscription_not_found', 'Pretplata nije pronađena.', 404);
const invalid = () => new DomainError('invite_invalid', 'Kod ili email nisu ispravni.', 409);
const locked = () =>
  new DomainError('invite_locked', 'Pozivnica je zaključana zbog previše pogrešnih pokušaja. Izdajte novu.', 409);

type ClaimOutcome = { ok: true; usedAt: Date } | { ok: false; error: DomainError };

@Injectable()
export class OwnerInviteService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly audit: AuditService,
  ) {}

  // Operator path. The subscription row lock serialises two parallel issues and
  // the partial unique index (one unused, unvoided invite per subscription) makes
  // "a new invite voids the old ones" a database guarantee.
  async issue(subscriptionId: string, body: unknown, actor: Actor): Promise<IssuedOwnerInvite> {
    const b = asRecord(body);
    rejectUnknownFields(b, ['email']);
    const email = requiredText('email', b.email, 254);
    if (!EMAIL.test(email)) throw unprocessable('Email adresa vlasnika nije ispravna.');
    if (!UUID.test(subscriptionId)) throw subscriptionNotFound();

    try {
      return await withTransaction(this.db, async (tx) => {
        const [sub] = await tx
          .select({ status: schema.subscription.status, lapsed: periodEnded })
          .from(schema.subscription)
          .where(eq(schema.subscription.id, subscriptionId))
          .for('update');
        if (!sub) throw subscriptionNotFound();
        if (!LIVE_STATUSES.includes(sub.status)) {
          throw new DomainError(
            'subscription_not_live',
            'Pretplata nije aktivna (probna ili aktivna) i ne može dobiti pozivnicu za vlasnika.',
            409,
          );
        }
        // Still `active` with the period run out (the sweep has not moved it yet).
        if (sub.lapsed) {
          throw new DomainError(
            'subscription_not_live',
            'Period pretplate je istekao i ne može dobiti pozivnicu za vlasnika.',
            409,
          );
        }

        // Void rather than delete: the history stays, and a child still
        // holding the older code is told "expired" instead of "never existed".
        const superseded = await tx
          .update(schema.ownerInvite)
          .set({ voidedAt: sql`now()` })
          .where(
            and(
              eq(schema.ownerInvite.subscriptionId, subscriptionId),
              isNull(schema.ownerInvite.usedAt),
              isNull(schema.ownerInvite.voidedAt),
            ),
          )
          .returning({ id: schema.ownerInvite.id });

        const code = newActivationCode(INVITE_CODE_LENGTH);
        const [row] = await tx
          .insert(schema.ownerInvite)
          .values({
            subscriptionId,
            email,
            codeHash: hashCode(code),
            expiresAt: sql`now() + interval '${sql.raw(String(INVITE_TTL_HOURS))} hours'`,
          })
          .returning({ id: schema.ownerInvite.id, expiresAt: schema.ownerInvite.expiresAt });
        await this.audit.record(tx, {
          actorType: 'operator',
          actorId: actor.id,
          action: 'owner_invite.issue',
          entityType: 'owner_invite',
          entityId: row.id,
          before: null,
          // The code itself never goes into the trail, only that one was issued.
          after: {
            subscriptionId,
            email,
            expiresAt: row.expiresAt.toISOString(),
            supersededInvites: superseded.length,
          },
          ip: actor.ip,
        });
        return { code, expiresAt: row.expiresAt.toISOString() };
      });
    } catch (err) {
      return rethrowConstraintViolation(err);
    }
  }

  // Hosted path: the current invite of a subscription that belongs to the
  // token's product (the live one if there is one, otherwise the most recent, so
  // a child can tell used / expired / locked from "none"). A subscription of
  // another product is indistinguishable from one without an invite.
  async read(productId: string, subscriptionId: string): Promise<OwnerInviteView> {
    if (!UUID.test(subscriptionId)) throw inviteNotFound();
    const [row] = await this.db
      .select({
        email: schema.ownerInvite.email,
        expiresAt: schema.ownerInvite.expiresAt,
        usedAt: schema.ownerInvite.usedAt,
      })
      .from(schema.ownerInvite)
      .innerJoin(schema.subscription, eq(schema.subscription.id, schema.ownerInvite.subscriptionId))
      .where(and(eq(schema.ownerInvite.subscriptionId, subscriptionId), eq(schema.subscription.productId, productId)))
      .orderBy(
        // Live first (false sorts before true), then newest.
        sql`(${schema.ownerInvite.usedAt} IS NOT NULL OR ${schema.ownerInvite.voidedAt} IS NOT NULL)`,
        desc(schema.ownerInvite.createdAt),
        desc(schema.ownerInvite.id),
      )
      .limit(1);
    if (!row) throw inviteNotFound();
    return { email: row.email, expiresAt: row.expiresAt.toISOString(), usedAt: row.usedAt ? row.usedAt.toISOString() : null };
  }

  // The child sends what the owner typed; the SERVER decides. The row lock on the
  // live invite serialises parallel claims, the wrong-guess counter is bumped in
  // the same transaction as the comparison (and committed even though the
  // request then fails), and success is a conditional UPDATE.
  async claim(token: { id: string; name: string; productId: string }, subscriptionId: string, body: unknown, ip?: string) {
    const b = asRecord(body);
    rejectUnknownFields(b, ['code', 'email']);
    if (typeof b.code !== 'string' || b.code.trim() === '' || b.code.length > 64) {
      throw unprocessable('Polje "code" je obavezno.');
    }
    if (typeof b.email !== 'string' || b.email.trim() === '' || b.email.length > 254) {
      throw unprocessable('Polje "email" je obavezno.');
    }
    if (!UUID.test(subscriptionId)) throw inviteNotFound();
    const givenHash = hashCode(b.code);
    const givenEmail = b.email.trim().toLowerCase();

    // The outcome is returned, not thrown inside the transaction: a throw would
    // roll back the failed-attempt counter that is the whole point.
    const outcome = await withTransaction(this.db, async (tx): Promise<ClaimOutcome> => {
      // Scoped to the token's product; FOR SHARE keeps the status steady until we commit.
      const [sub] = await tx
        .select({ status: schema.subscription.status, lapsed: periodEnded })
        .from(schema.subscription)
        .where(and(eq(schema.subscription.id, subscriptionId), eq(schema.subscription.productId, token.productId)))
        .for('share');
      if (!sub) return { ok: false, error: inviteNotFound() };
      if (!LIVE_STATUSES.includes(sub.status)) {
        return {
          ok: false,
          error: new DomainError(
            'subscription_not_live',
            'Pretplata nije aktivna (probna ili aktivna) i pozivnica se ne može iskoristiti.',
            409,
          ),
        };
      }
      if (sub.lapsed) {
        return {
          ok: false,
          error: new DomainError(
            'subscription_not_live',
            'Period pretplate je istekao i pozivnica se ne može iskoristiti.',
            409,
          ),
        };
      }

      const [live] = await tx
        .select({
          id: schema.ownerInvite.id,
          email: schema.ownerInvite.email,
          codeHash: schema.ownerInvite.codeHash,
          expired: sql<boolean>`${schema.ownerInvite.expiresAt} <= now()`,
        })
        .from(schema.ownerInvite)
        .where(
          and(
            eq(schema.ownerInvite.subscriptionId, subscriptionId),
            isNull(schema.ownerInvite.usedAt),
            isNull(schema.ownerInvite.voidedAt),
          ),
        )
        .for('update');
      if (!live) {
        // No live invite: say why, from the most recent one.
        const [last] = await tx
          .select({ usedAt: schema.ownerInvite.usedAt, failedAttempts: schema.ownerInvite.failedAttempts })
          .from(schema.ownerInvite)
          .where(eq(schema.ownerInvite.subscriptionId, subscriptionId))
          .orderBy(desc(schema.ownerInvite.createdAt), desc(schema.ownerInvite.id))
          .limit(1);
        if (!last) return { ok: false, error: inviteNotFound() };
        if (last.usedAt) return { ok: false, error: new DomainError('invite_used', 'Pozivnica je već iskorišćena.', 409) };
        if (last.failedAttempts >= MAX_FAILED_ATTEMPTS) return { ok: false, error: locked() };
        return { ok: false, error: new DomainError('invite_expired', 'Pozivnica je istekla.', 409) };
      }
      if (live.expired) return { ok: false, error: new DomainError('invite_expired', 'Pozivnica je istekla.', 409) };

      // Both comparisons always run (no short-circuit) so timing does not say
      // which of the two was wrong; the hash comparison is constant-time.
      const stored = Buffer.from(live.codeHash);
      const codeOk = stored.length === givenHash.length && timingSafeEqual(stored, givenHash);
      const emailOk = live.email.trim().toLowerCase() === givenEmail;
      if (!codeOk || !emailOk) {
        const [bumped] = await tx
          .update(schema.ownerInvite)
          .set({
            failedAttempts: sql`${schema.ownerInvite.failedAttempts} + 1`,
            // The fifth wrong guess voids the invite; the operator must issue a new one.
            voidedAt: sql`CASE WHEN ${schema.ownerInvite.failedAttempts} + 1 >= ${MAX_FAILED_ATTEMPTS} THEN now() ELSE NULL END`,
          })
          .where(eq(schema.ownerInvite.id, live.id))
          .returning({ failedAttempts: schema.ownerInvite.failedAttempts });
        await this.audit.record(tx, {
          actorType: 'service',
          actorId: token.id,
          action: 'owner_invite.claim_failed',
          entityType: 'owner_invite',
          entityId: live.id,
          before: { failedAttempts: bumped.failedAttempts - 1 },
          after: {
            subscriptionId,
            failedAttempts: bumped.failedAttempts,
            locked: bumped.failedAttempts >= MAX_FAILED_ATTEMPTS,
            attemptedBy: `servisni token ${token.name}`,
          },
          ip,
        });
        return { ok: false, error: invalid() };
      }

      const claimed = await tx
        .update(schema.ownerInvite)
        .set({ usedAt: sql`now()` })
        .where(
          and(
            eq(schema.ownerInvite.id, live.id),
            isNull(schema.ownerInvite.usedAt),
            isNull(schema.ownerInvite.voidedAt),
            sql`${schema.ownerInvite.expiresAt} > now()`,
          ),
        )
        .returning({ usedAt: schema.ownerInvite.usedAt });
      if (claimed.length === 0) {
        return { ok: false, error: new DomainError('invite_expired', 'Pozivnica je istekla.', 409) };
      }
      const usedAt = claimed[0].usedAt!;
      await this.audit.record(tx, {
        actorType: 'service',
        actorId: token.id,
        action: 'owner_invite.claim',
        entityType: 'owner_invite',
        entityId: live.id,
        before: { usedAt: null },
        after: { subscriptionId, usedAt: usedAt.toISOString(), claimedBy: `servisni token ${token.name}` },
        ip,
      });
      return { ok: true, usedAt };
    });
    if (!outcome.ok) throw outcome.error;
    return { usedAt: outcome.usedAt.toISOString() };
  }
}
