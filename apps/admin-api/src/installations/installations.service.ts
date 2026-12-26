import { Inject, Injectable, Logger } from '@nestjs/common';
import { and, count, desc, eq, getTableColumns, gt, isNull, ne, sql } from 'drizzle-orm';
import type { LicenseEnvelope, SignedKeySet } from '@platform/licensing';
import { AuditService } from '../audit/audit.service';
import { DomainError, productArchived } from '../common/errors';
import { asRecord, rejectUnknownFields, requiredText, rethrowConstraintViolation, rethrowLockConflict, unprocessable, UUID } from '../common/validation';
import { DB, Db, withTransaction } from '../db/database.module';
import * as schema from '../db/schema';
import { KEY_ROTATION_LOCK, KeysService } from '../keys/keys.service';
import { issueLicense } from '../licenses/license-issuer';
import { Actor } from '../operators/operators.service';
import { INSTALLATIONS_LIMIT } from '../plans/entitlements';
import { enqueueOutbox } from '../licenses/outbox';
import { storedSubscriptionRights } from '../plans/subscription-rights';
import { activationLapsedExpr, periodEnded } from '../subscriptions/period-ended';
import { CODE_TTL_MS, hashCode, newActivationCode, parsePublicKey } from './activation-code';

const logger = new Logger('InstallationsService');

export const KINDS =['on_prem', 'hosted'] as const;

// Allow-list: a past_due, suspended or cancelled subscription gets no new
// installations (and a status added later is refused until someone decides).
const LIVE_STATUSES = ['trial', 'active'];

export interface CreatedInstallation {
  id: string;
  subscriptionId: string;
  kind: string;
  name: string;
  status: 'pending';
  createdAt: string;
  // Shown exactly once: only its hash is stored.
  activationCode: string;
  activationCodeExpiresAt: string;
}

export interface ActivationResult {
  installationId: string;
  license: LicenseEnvelope;
  keySet: SignedKeySet;
}

// One message for an expired and a used code, so the endpoint does not tell a
// caller which of the two a guessed-at code was.
const codeUsed = () =>
  new DomainError('activation_code_used', 'Aktivacioni kod je već iskorišćen ili je istekao.', 409);

@Injectable()
export class InstallationsService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly audit: AuditService,
    private readonly keys: KeysService,
  ) {}

  async create(subscriptionId: string, body: unknown, actor: Actor): Promise<CreatedInstallation> {
    const b = asRecord(body);
    rejectUnknownFields(b, ['kind', 'name']);
    if (typeof b.kind !== 'string' || !(KINDS as readonly string[]).includes(b.kind)) {
      throw unprocessable(`Vrsta instalacije mora biti jedna od vrednosti: ${KINDS.join(', ')}.`, 'invalid_kind');
    }
    const kind = b.kind;
    const name = requiredText('name', b.name, 200);
    if (!UUID.test(subscriptionId)) throw this.subscriptionNotFound();

    try {
      return await withTransaction(this.db, async (tx) => {
        // The lock is the claim on "room left under the limit": the count below
        // is only trustworthy while no parallel creation can insert between it
        // and our INSERT. FOR UPDATE (not NO KEY UPDATE) so two creations
        // queue on each other as well as behind a subscription edit.
        const [sub] = await tx
          .select({ ...getTableColumns(schema.subscription), lapsed: periodEnded })
          .from(schema.subscription)
          .where(eq(schema.subscription.id, subscriptionId))
          .for('update');
        if (!sub) throw this.subscriptionNotFound();
        if (!LIVE_STATUSES.includes(sub.status)) {
          throw new DomainError(
            'subscription_not_live',
            'Pretplata nije aktivna (probna ili aktivna) i ne može dobiti novu instalaciju.',
            409,
          );
        }
        // Still `active` but the period has run out (the sweep has not moved it
        // yet): no new installation, no grace for new ones.
        if (sub.lapsed) {
          throw new DomainError(
            'subscription_not_live',
            'Period pretplate je istekao i ne može dobiti novu instalaciju.',
            409,
          );
        }

        // A plain read, not a lock: locking the product while holding the
        // subscription row would invert the order a product edit uses (product,
        // then the change-feed rows that reference subscriptions) and could deadlock.
        const [prod] = await tx
          .select({ status: schema.product.status, deliveryKinds: schema.product.deliveryKinds })
          .from(schema.product)
          .where(eq(schema.product.id, sub.productId));
        if (!prod) throw new Error('Integrity error: subscription without product');
        if (prod.status !== 'active') throw productArchived();
        if (!prod.deliveryKinds.includes(kind)) {
          throw unprocessable(
            `Proizvod se ne isporučuje kao "${kind}" (dozvoljeno: ${[...prod.deliveryKinds].sort().join(', ')}).`,
            'delivery_kind_not_allowed',
          );
        }

        const rights = await storedSubscriptionRights(tx, sub);
        const limit = rights.limits[INSTALLATIONS_LIMIT];
        // A revoked installation frees its slot; pending and active ones hold it.
        const [{ used }] = await tx
          .select({ used: count() })
          .from(schema.installation)
          .where(and(eq(schema.installation.subscriptionId, subscriptionId), ne(schema.installation.status, 'revoked')));
        if (limit !== null && limit !== undefined && used >= limit) {
          throw new DomainError(
            'installation_limit',
            `Dostignut je najveći broj instalacija za ovu pretplatu (${limit}).`,
            409,
          );
        }

        const [row] = await tx
          .insert(schema.installation)
          .values({ subscriptionId, kind, name })
          .returning();
        const code = newActivationCode();
        const expiresAt = new Date(Date.now() + CODE_TTL_MS);
        await tx.insert(schema.activationCode).values({ installationId: row.id, codeHash: hashCode(code), expiresAt });
        await this.audit.record(tx, {
          actorType: actor.kind ?? 'operator',
          actorId: actor.id,
          action: 'installation.create',
          entityType: 'installation',
          entityId: row.id,
          before: null,
          // The code itself never goes into the trail, only that one was issued.
          after: {
            subscriptionId,
            kind,
            name,
            status: 'pending',
            activationCodeExpiresAt: expiresAt.toISOString(),
            // Named here (not as a key containing "token", which the audit scrub drops).
            ...(actor.kind === 'service' ? { requestedBy: `servisni token ${actor.name ?? actor.id}` } : {}),
          },
          ip: actor.ip,
        });
        return {
          id: row.id,
          subscriptionId,
          kind,
          name,
          status: 'pending' as const,
          createdAt: row.createdAt.toISOString(),
          activationCode: code,
          activationCodeExpiresAt: expiresAt.toISOString(),
        };
      });
    } catch (err) {
      return rethrowConstraintViolation(err);
    }
  }

  // Everything happens in ONE transaction: if issuing the licence fails (no
  // signing key, an unavailable PEM) the code claim and the status change roll
  // back with it, so the operator's code is not burned by a server-side fault.
  async activate(body: unknown, ip?: string): Promise<ActivationResult> {
    const b = asRecord(body);
    rejectUnknownFields(b, ['code', 'publicKey']);
    if (typeof b.code !== 'string' || b.code.trim() === '' || b.code.length > 64) {
      throw unprocessable('Polje "code" je obavezno.');
    }
    const publicKey = parsePublicKey(b.publicKey);
    const hash = hashCode(b.code);

    try {
    return await withTransaction(this.db, async (tx) => {
      // Shared rotation lock FIRST, before any row lock. issueLicense takes it
      // anyway, but only after the code and installation rows are locked here;
      // a rotation holding it exclusively would then stall every activation
      // WITH its row locks held, blocking a revoke of the same installation
      // behind a key rotation. Taking it up front makes the wait row-lock-free.
      await tx.execute(sql`SELECT pg_advisory_xact_lock_shared(${KEY_ROTATION_LOCK})`);
      // The claim: the UPDATE is the guard. A parallel request with the same
      // code waits on this row's lock, re-evaluates `used_at IS NULL` after we
      // commit and gets no row.
      const claimed = await tx
        .update(schema.activationCode)
        .set({ usedAt: sql`clock_timestamp()` })
        .where(
          and(
            eq(schema.activationCode.codeHash, hash),
            isNull(schema.activationCode.usedAt),
            gt(schema.activationCode.expiresAt, sql`clock_timestamp()`),
          ),
        )
        .returning({ installationId: schema.activationCode.installationId });
      if (claimed.length === 0) {
        const [known] = await tx
          .select({
            installationId: schema.activationCode.installationId,
            usedAt: schema.activationCode.usedAt,
            live: sql<boolean>`${schema.activationCode.expiresAt} > clock_timestamp()`,
          })
          .from(schema.activationCode)
          .where(eq(schema.activationCode.codeHash, hash));
        if (!known) throw new DomainError('activation_code_unknown', 'Aktivacioni kod nije pronađen.', 404);
        // Retry of a lost response: same code AND the same key that is bound to
        // the installation, before the code expires. Returns the stored licence
        // (no new revision, nothing written); any other key stays a 409.
        // The lookup always runs (also for an expired code) so the answer takes
        // the same path whatever the reason; FOR SHARE keeps a parallel revoke
        // or suspension from slipping between this read and the licence read.
        const [inst] = await tx
          .select({
            status: schema.installation.status,
            publicKey: schema.installation.publicKey,
            subscriptionStatus: schema.subscription.status,
          })
          .from(schema.installation)
          .innerJoin(schema.subscription, eq(schema.subscription.id, schema.installation.subscriptionId))
          .where(eq(schema.installation.id, known.installationId))
          .for('share', { of: [schema.installation, schema.subscription] });
        // A suspended or cancelled subscription gets no replay, like a fresh activation.
        if (
          known.usedAt !== null &&
          known.live &&
          inst &&
          LIVE_STATUSES.includes(inst.subscriptionStatus) &&
          inst.status === 'active' &&
          inst.publicKey === publicKey
        ) {
          const [latest] = await tx
            .select({ envelope: schema.license.envelope })
            .from(schema.license)
            .where(eq(schema.license.installationId, known.installationId))
            .orderBy(desc(schema.license.revision))
            .limit(1);
          if (latest) {
            const keySet = await this.keys.latestKeySet(tx);
            // Not audited (a retry loop could flood the table); a log line is enough to see it.
            logger.warn(`Activation replay for installation ${known.installationId} from ${ip ?? 'unknown ip'}`);
            return { installationId: known.installationId, license: latest.envelope as LicenseEnvelope, keySet };
          }
        }
        throw codeUsed();
      }
      const installationId = claimed[0].installationId;

      // A subscription that stopped being trial|active while the code waited
      // (past_due, suspended, cancelled) must not bring a new installation to
      // life, the same allow-list creation applies. FOR SHARE holds the status
      // steady until we commit: a parallel suspension queues behind us instead
      // of slipping between this check and the licence below. The throw rolls
      // the claim back, so the code is not burned and works once the
      // subscription is live again.
      // clock_timestamp(), not now(): the transaction began before the wait for the rotation lock
      // above, so now() could still be inside a period that has ended since. It is read ONCE (a
      // MATERIALIZED CTE) and both the period check and the licence's issue instant come from that
      // single value; two separate clock_timestamp() calls would leave a microsecond gap between them.
      const {
        rows: [owner],
      } = await tx.execute<{ status: string; lapsed: boolean; checked_at_ms: number }>(sql`
        WITH c AS MATERIALIZED (SELECT clock_timestamp() AS t)
        SELECT s.status,
               ${activationLapsedExpr(sql`c.t`, sql`s.current_period_end`, sql`s.cancel_at`)} AS lapsed,
               (extract(epoch from c.t) * 1000)::float8 AS checked_at_ms
        FROM installation i
        JOIN subscription s ON s.id = i.subscription_id
        CROSS JOIN c
        WHERE i.id = ${installationId}
        FOR SHARE OF s`);
      if (!owner || !LIVE_STATUSES.includes(owner.status)) {
        throw new DomainError(
          'subscription_not_live',
          'Pretplata nije aktivna (probna ili aktivna) i instalacija se ne može aktivirati.',
          409,
        );
      }
      // Period ended but the sweep has not yet moved the row off `active`: same refusal.
      if (owner.lapsed) {
        throw new DomainError(
          'subscription_not_live',
          'Period pretplate je istekao i instalacija se ne može aktivirati.',
          409,
        );
      }

      // Allow-list on `pending`: an installation revoked while it waited must
      // not come back to life by presenting its code.
      const activated = await tx
        .update(schema.installation)
        .set({ status: 'active', publicKey, lastHeartbeatSeq: null })
        .where(and(eq(schema.installation.id, installationId), eq(schema.installation.status, 'pending')))
        .returning({ id: schema.installation.id });
      if (activated.length === 0) {
        throw new DomainError('installation_not_pending', 'Instalacija nije u stanju čekanja i ne može se aktivirati.', 409);
      }

      // The UPDATE above can wait (a row lock on the installation), and the period can end while it
      // does. The subscription row is held FOR SHARE, so its dates cannot change; only the clock moves.
      // Check again on a fresh clock: if the period has ended by now, refuse (409) instead of writing a
      // licence the client would see as expired at once. The throw rolls everything back, the code
      // included. What remains is the few milliseconds of the licence write itself.
      const {
        rows: [again],
      } = await tx.execute<{ lapsed: boolean }>(sql`
        SELECT ${activationLapsedExpr(sql`clock_timestamp()`, sql`s.current_period_end`, sql`s.cancel_at`)} AS lapsed
        FROM installation i JOIN subscription s ON s.id = i.subscription_id
        WHERE i.id = ${installationId}`);
      if (!again || again.lapsed) {
        throw new DomainError(
          'subscription_not_live',
          'Period pretplate je istekao i instalacija se ne može aktivirati.',
          409,
        );
      }

      // Issued at the instant the period was first checked (the value that check compared against).
      // Date keeps milliseconds, so the instant is truncated down: issued_at is never later than it, and
      // the 1 ms margin in activationLapsedExpr keeps it strictly before valid_until.
      const { revision, envelope } = await issueLicense(tx, installationId, this.keys, new Date(owner.checked_at_ms));
      const keySet = await this.keys.latestKeySet(tx);
      await this.audit.record(tx, {
        actorType: 'system',
        actorId: null,
        action: 'installation.activate',
        entityType: 'installation',
        entityId: installationId,
        before: { status: 'pending' },
        after: { status: 'active', publicKey, licenseRevision: revision },
        ip,
      });
      return { installationId, license: envelope, keySet };
    });
    } catch (err) {
      return rethrowLockConflict(err);
    }
  }

  // Allowed from pending and from active. The UPDATE is the guard: of two
  // parallel revokes exactly one gets a row back, the other is a 409, and
  // only the winner writes the audit event and the outbox event.
  async revoke(id: string, body: unknown, actor: Actor): Promise<{ id: string; status: 'revoked' }> {
    const b = asRecord(body);
    rejectUnknownFields(b, ['reason']);
    const reason = requiredText('reason', b.reason, 500);
    const notFound = () => new DomainError('installation_not_found', 'Instalacija nije pronađena.', 404);
    if (!UUID.test(id)) throw notFound();

    try {
      return await withTransaction(this.db, async (tx) => {
        // Lock order is activation_code -> installation, the same as
        // activate(). The reverse order (installation first) deadlocks with a
        // parallel activation that holds the code row and wants the installation.
        // A pending installation still holds a usable activation code; expire it
        // (an activation that claimed it first keeps it: used_at is then set).
        // If the revoke ends in 404/409 this rolls back with the rest.
        await tx
          .update(schema.activationCode)
          .set({ expiresAt: sql`now()` })
          .where(and(eq(schema.activationCode.installationId, id), isNull(schema.activationCode.usedAt)));

        // Locked only to report an honest "before" status; the claim below
        // does not depend on this read.
        const [current] = await tx
          .select({ status: schema.installation.status })
          .from(schema.installation)
          .where(eq(schema.installation.id, id))
          .for('update');
        if (!current) throw notFound();

        const revoked = await tx
          .update(schema.installation)
          .set({ status: 'revoked' })
          .where(and(eq(schema.installation.id, id), ne(schema.installation.status, 'revoked')))
          .returning({ id: schema.installation.id });
        if (revoked.length === 0) {
          throw new DomainError('already_revoked', 'Instalacija je već opozvana.', 409);
        }

        await this.audit.record(tx, {
          actorType: 'operator',
          actorId: actor.id,
          action: 'installation.revoke',
          entityType: 'installation',
          entityId: id,
          before: { status: current.status },
          after: { status: 'revoked', reason },
          ip: actor.ip,
        });
        await enqueueOutbox(tx, 'installation.revoked', { installationId: id });
        return { id, status: 'revoked' as const };
      });
    } catch (err) {
      return rethrowLockConflict(err);
    }
  }

  private subscriptionNotFound() {
    return new DomainError('subscription_not_found', 'Pretplata nije pronađena.', 404);
  }
}
