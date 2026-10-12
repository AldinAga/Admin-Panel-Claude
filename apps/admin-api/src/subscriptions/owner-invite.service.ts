import { Inject, Injectable } from '@nestjs/common';
import { and, desc, eq, gt, inArray, isNull, sql } from 'drizzle-orm';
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
import { CODE_TTL_MS, hashCode, newActivationCode } from '../installations/activation-code';
import { Actor } from '../operators/operators.service';

// 12 characters from the 31-symbol activation alphabet = ~59 bits. The invite
// is the only credential between the public internet and a restaurant's owner
// account, and it is typed by a person, so it is longer than an activation code.
export const INVITE_CODE_LENGTH = 12;
// Same 72 h window as an activation code.
export const INVITE_TTL_MS = CODE_TTL_MS;

// Allow-list, as for installations: an invite is for a customer who is being
// onboarded, not for a cancelled, suspended or past_due one.
const LIVE_STATUSES = ['trial', 'active'];

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const SHA256_HEX = /^[0-9a-f]{64}$/i;

export interface IssuedOwnerInvite {
  // Shown exactly once: only its hash is stored.
  code: string;
  expiresAt: string;
}

export interface OwnerInviteView {
  email: string;
  // sha256 (hex) of the normalised code, see hashCode().
  codeHash: string;
  expiresAt: string;
  usedAt: string | null;
}

const inviteNotFound = () => new DomainError('invite_not_found', 'Pozivnica nije pronađena.', 404);

@Injectable()
export class OwnerInviteService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly audit: AuditService,
  ) {}

  // Operator path. The subscription row lock serialises two parallel issues, so
  // "a new invite voids the old ones" cannot interleave into two live invites.
  async issue(subscriptionId: string, body: unknown, actor: Actor): Promise<IssuedOwnerInvite> {
    const b = asRecord(body);
    rejectUnknownFields(b, ['email']);
    const email = requiredText('email', b.email, 254);
    if (!EMAIL.test(email)) throw unprocessable('Email adresa vlasnika nije ispravna.');
    if (!UUID.test(subscriptionId)) throw subscriptionNotFound();

    try {
      return await withTransaction(this.db, async (tx) => {
        const [sub] = await tx
          .select({ status: schema.subscription.status })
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

        // Void rather than delete: the history stays, and a child still holding
        // the older code's hash is told "expired" instead of "never existed".
        const superseded = await tx
          .update(schema.ownerInvite)
          .set({ expiresAt: sql`now()` })
          .where(
            and(
              eq(schema.ownerInvite.subscriptionId, subscriptionId),
              isNull(schema.ownerInvite.usedAt),
              gt(schema.ownerInvite.expiresAt, sql`now()`),
            ),
          )
          .returning({ id: schema.ownerInvite.id });

        const code = newActivationCode(INVITE_CODE_LENGTH);
        const expiresAt = new Date(Date.now() + INVITE_TTL_MS);
        const [row] = await tx
          .insert(schema.ownerInvite)
          .values({ subscriptionId, email, codeHash: hashCode(code), expiresAt })
          .returning({ id: schema.ownerInvite.id });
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
            expiresAt: expiresAt.toISOString(),
            supersededInvites: superseded.length,
          },
          ip: actor.ip,
        });
        return { code, expiresAt: expiresAt.toISOString() };
      });
    } catch (err) {
      return rethrowConstraintViolation(err);
    }
  }

  // Hosted path: the newest invite of a subscription that belongs to the
  // token's product. A subscription of another product is indistinguishable
  // from one without an invite.
  async read(productId: string, subscriptionId: string): Promise<OwnerInviteView> {
    if (!UUID.test(subscriptionId)) throw inviteNotFound();
    const [row] = await this.db
      .select({
        email: schema.ownerInvite.email,
        codeHash: schema.ownerInvite.codeHash,
        expiresAt: schema.ownerInvite.expiresAt,
        usedAt: schema.ownerInvite.usedAt,
      })
      .from(schema.ownerInvite)
      .innerJoin(schema.subscription, eq(schema.subscription.id, schema.ownerInvite.subscriptionId))
      .where(and(eq(schema.ownerInvite.subscriptionId, subscriptionId), eq(schema.subscription.productId, productId)))
      .orderBy(desc(schema.ownerInvite.createdAt), desc(schema.ownerInvite.id))
      .limit(1);
    if (!row) throw inviteNotFound();
    return {
      email: row.email,
      codeHash: Buffer.from(row.codeHash).toString('hex'),
      expiresAt: row.expiresAt.toISOString(),
      usedAt: row.usedAt ? row.usedAt.toISOString() : null,
    };
  }

  // The claim: the UPDATE is the guard (used_at IS NULL AND expires_at > now()),
  // so of two parallel claims exactly one gets a row back. `codeHash` is optional
  // but lets a child name the invite whose code it verified, so a claim made
  // after the operator issued a NEWER invite cannot burn the new one.
  async claim(token: { id: string; name: string; productId: string }, subscriptionId: string, body: unknown, ip?: string) {
    const b = asRecord(body);
    rejectUnknownFields(b, ['codeHash']);
    let wanted: Buffer | null = null;
    if (b.codeHash !== undefined) {
      if (typeof b.codeHash !== 'string' || !SHA256_HEX.test(b.codeHash)) {
        throw unprocessable('Polje "codeHash" mora biti SHA-256 u heksadecimalnom zapisu (64 znaka).');
      }
      wanted = Buffer.from(b.codeHash, 'hex');
    }
    if (!UUID.test(subscriptionId)) throw inviteNotFound();

    return await withTransaction(this.db, async (tx) => {
      // Scoped to the token's product: another product's subscription is a 404.
      const own = and(
        eq(schema.ownerInvite.subscriptionId, subscriptionId),
        inArray(
          schema.ownerInvite.subscriptionId,
          tx.select({ id: schema.subscription.id }).from(schema.subscription).where(eq(schema.subscription.productId, token.productId)),
        ),
      );
      const invites = await tx
        .select({ id: schema.ownerInvite.id, codeHash: schema.ownerInvite.codeHash })
        .from(schema.ownerInvite)
        .where(own)
        .orderBy(desc(schema.ownerInvite.createdAt), desc(schema.ownerInvite.id));
      if (invites.length === 0) throw inviteNotFound();
      const target = wanted ? invites.find((i) => Buffer.from(i.codeHash).equals(wanted)) : invites[0];
      if (!target) {
        throw new DomainError('invite_mismatch', 'Kod ne odgovara pozivnici za ovu pretplatu.', 409);
      }

      const claimed = await tx
        .update(schema.ownerInvite)
        .set({ usedAt: sql`now()` })
        .where(
          and(
            eq(schema.ownerInvite.id, target.id),
            isNull(schema.ownerInvite.usedAt),
            gt(schema.ownerInvite.expiresAt, sql`now()`),
          ),
        )
        .returning({ usedAt: schema.ownerInvite.usedAt });
      if (claimed.length === 0) {
        // Re-read to say WHY; unlike activation codes this endpoint is
        // authenticated, so telling used from expired leaks nothing.
        const [now] = await tx
          .select({ usedAt: schema.ownerInvite.usedAt })
          .from(schema.ownerInvite)
          .where(eq(schema.ownerInvite.id, target.id));
        if (now?.usedAt) throw new DomainError('invite_used', 'Pozivnica je već iskorišćena.', 409);
        throw new DomainError('invite_expired', 'Pozivnica je istekla.', 409);
      }
      const usedAt = claimed[0].usedAt!;
      await this.audit.record(tx, {
        actorType: 'service',
        actorId: token.id,
        action: 'owner_invite.claim',
        entityType: 'owner_invite',
        entityId: target.id,
        before: { usedAt: null },
        after: { subscriptionId, usedAt: usedAt.toISOString(), claimedBy: `servisni token ${token.name}` },
        ip,
      });
      return { usedAt: usedAt.toISOString() };
    });
  }
}

const subscriptionNotFound = () => new DomainError('subscription_not_found', 'Pretplata nije pronađena.', 404);

