import { Inject, Injectable } from '@nestjs/common';
import { and, asc, desc, eq, gt, inArray, sql } from 'drizzle-orm';
import { randomBytes } from 'node:crypto';
import {
  derivePublicKey,
  generateSigningKeyPair,
  signKeySet,
  type PublicKeyEntry,
  type SignedKeySet,
} from '@platform/licensing';
import { AuditService } from '../audit/audit.service';
import { DomainError } from '../common/errors';
import { DB, Db, withTransaction } from '../db/database.module';
import * as schema from '../db/schema';
import { enqueueOutbox } from '../licenses/outbox';
import { Actor } from '../operators/operators.service';
import { KeyStore } from './key-store';

// Fixed key for pg_advisory_xact_lock: two rotations must not interleave, or
// both would read the same "current" key and publish competing sets. Issuers
// take it in SHARED mode, so a licence is never stamped with a signer that a
// concurrent rotation has just retired; issuers do not block each other.
export const KEY_ROTATION_LOCK = 8_100_001;
// Used when there are no products to take lease+grace from (30 + 7 days).
const DEFAULT_RETIRING_DAYS = 37;
// Mirrors MAX_LICENSE_SPAN_MS in license-issuer (which imports this file, so the
// constant cannot be imported back without a cycle).
const MAX_RETIRING_DAYS = 90;
const MAX_SETS_PER_PAGE = 50;
const DAY_MS = 86_400_000;
const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

// sig-YYYYMMDDHHmmss-XXXXXX (UTC). The timestamp makes ids sort by age; the
// random tail keeps two rotations within one second apart.
export function newKeyId(at: Date): string {
  const stamp = at.toISOString().replace(/\.\d+Z$/, '').replace(/[-:T]/g, '');
  const tail = Array.from(randomBytes(6), (b) => BASE32[b & 31]).join('');
  return `sig-${stamp}-${tail}`;
}

@Injectable()
export class KeysService {
  // Replaceable so a spec can prove strictly increasing issued_at under a
  // clock that stands still or runs backwards.
  clock: () => Date = () => new Date();

  // Counts the rotations committed by THIS process. InstallationApiService keeps a pause only while it is
  // unchanged: a new signing key is exactly what ends a "no_signing_key" failure. Another process's rotation
  // is not seen; the pause is 60 s at most.
  rotationEpoch = 0;

  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly audit: AuditService,
    private readonly store: KeyStore,
  ) {}

  // `exec` lets an issuer read the active key inside its own transaction, after
  // it has taken the shared rotation lock.
  // activeFrom lets an issuer refuse to stamp a licence before the key existed.
  async currentSigner(
    exec: Pick<Db, 'select'> = this.db,
  ): Promise<{ keyId: string; privateKeyPem: string; activeFrom: Date }> {
    const rows = await exec
      .select({
        keyId: schema.signingKey.keyId,
        publicKey: schema.signingKey.publicKey,
        activeFrom: schema.signingKey.activeFrom,
      })
      .from(schema.signingKey)
      .where(eq(schema.signingKey.status, 'active'));
    if (rows.length === 0) {
      throw new DomainError('no_signing_key', 'Ne postoji aktivan ključ za potpisivanje. Rotirajte ključeve.', 503);
    }
    if (rows.length > 1) {
      throw new Error('Integrity error: more than one active signing key');
    }
    return {
      keyId: rows[0].keyId,
      privateKeyPem: await this.loadPem(rows[0].keyId, rows[0].publicKey),
      activeFrom: rows[0].activeFrom,
    };
  }

  // The file must belong to the row: a swapped or stale PEM would sign
  // licences that no published public key verifies, which is worse than refusing.
  private async loadPem(keyId: string, expectedPublicKey: string): Promise<string> {
    try {
      const pem = await this.store.load(keyId);
      if (derivePublicKey(pem) !== expectedPublicKey) throw new Error('PEM does not match the stored public key');
      return pem;
    } catch {
      // The row says this key exists but its file does not: signing with
      // anything else would be a fake, so fail loudly. The path stays out of the body.
      throw new DomainError('signing_key_unavailable', 'Privatni ključ za potpisivanje nije dostupan.', 503);
    }
  }

  // `exec` lets activation read the set inside the transaction that issues the
  // first licence, so the pair it returns is consistent and a missing set
  // rolls the activation back instead of failing after commit.
  async latestKeySet(exec: Pick<Db, 'select'> = this.db): Promise<SignedKeySet> {
    const [row] = await exec
      .select({ envelope: schema.keySet.envelope })
      .from(schema.keySet)
      .orderBy(desc(schema.keySet.issuedAt))
      .limit(1);
    if (!row) {
      throw new DomainError('no_key_set', 'Skup ključeva još nije objavljen.', 503);
    }
    return row.envelope as SignedKeySet;
  }

  // Public keys only: the private PEM lives in the key store and is never read
  // here. Fields are listed explicitly so a new column cannot leak by accident.
  async listKeys() {
    const rows = await this.db
      .select({
        keyId: schema.signingKey.keyId,
        status: schema.signingKey.status,
        activeFrom: schema.signingKey.activeFrom,
        activeUntil: schema.signingKey.activeUntil,
        retireAfter: schema.signingKey.retireAfter,
        publicKey: schema.signingKey.publicKey,
      })
      .from(schema.signingKey)
      .orderBy(desc(schema.signingKey.activeFrom), desc(schema.signingKey.id));
    const [latest] = await this.db
      .select({ issuedAt: schema.keySet.issuedAt })
      .from(schema.keySet)
      .orderBy(desc(schema.keySet.issuedAt))
      .limit(1);
    const iso = (d: Date | null) => (d ? d.toISOString() : null);
    return {
      keys: rows.map((r) => ({
        keyId: r.keyId,
        status: r.status,
        activeFrom: r.activeFrom.toISOString(),
        activeUntil: iso(r.activeUntil),
        retireAfter: iso(r.retireAfter),
        publicKey: r.publicKey,
      })),
      latestKeySetIssuedAt: iso(latest?.issuedAt ?? null),
    };
  }

  // Every set published after `since`, oldest first, so an installation that
  // missed several rotations can walk the chain one accepted set at a time.
  async keySetsSince(since: Date): Promise<{ keySets: SignedKeySet[] }> {
    const rows = await this.db
      .select({ envelope: schema.keySet.envelope })
      .from(schema.keySet)
      .where(gt(schema.keySet.issuedAt, since))
      .orderBy(asc(schema.keySet.issuedAt))
      .limit(MAX_SETS_PER_PAGE);
    return { keySets: rows.map((r) => r.envelope as SignedKeySet) };
  }

  // A failure at COMMIT is ambiguous: the server may have committed before the
  // connection dropped. Deleting the PEM of a key that is in fact committed
  // would make it unable to sign anything ever, so the file is removed only on
  // a positive answer that no row exists; if the question itself fails, keep it
  // (an orphan file is harmless, a missing one is not).
  private async certainlyNotCommitted(keyId: string): Promise<boolean> {
    try {
      const rows = await this.db
        .select({ id: schema.signingKey.id })
        .from(schema.signingKey)
        .where(eq(schema.signingKey.keyId, keyId));
      return rows.length === 0;
    } catch {
      return false;
    }
  }

  async rotate(actor: Actor): Promise<{ newKeyId: string }> {
    let writtenKeyId: string | null = null;
    try {
      const result = await withTransaction(this.db, async (tx) => {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(${KEY_ROTATION_LOCK})`);

        const [last] = await tx
          .select({ issuedAt: schema.keySet.issuedAt })
          .from(schema.keySet)
          .orderBy(desc(schema.keySet.issuedAt))
          .limit(1);
        // Strictly greater than the previous set even if the clock is
        // behind it: acceptKeySet treats an equal or older issued_at as stale.
        const wall = this.clock();
        const issuedAt = last && last.issuedAt.getTime() + 1 > wall.getTime() ? new Date(last.issuedAt.getTime() + 1) : wall;

        const live = await tx
          .select()
          .from(schema.signingKey)
          .where(inArray(schema.signingKey.status, ['active', 'retiring']));
        const actives = live.filter((k) => k.status === 'active');
        if (actives.length > 1) throw new Error('Integrity error: more than one active signing key');
        const previous = actives[0] ?? null;

        // Keys whose window has closed leave the set (that is the revocation).
        const expired = live.filter(
          // A retiring row without retire_after predates migration 0005's
          // backfill; its active_until is the only date it has, so use that
          // rather than keeping it in the published set forever.
          (k) => {
            const leaves = k.retireAfter ?? k.activeUntil;
            return k.status === 'retiring' && leaves !== null && leaves.getTime() <= issuedAt.getTime();
          },
        );
        const stillTrusted = live.filter((k) => k.status === 'retiring' && !expired.includes(k));

        // Two dates (SPEC 5): active_until is the last instant the key may have
        // signed, i.e. now; retire_after is when the key leaves the set, once
        // every licence it issued has run through lease and grace.
        let retireAfter: Date | null = null;
        if (previous) {
          const [{ days }] = await tx
            .select({ days: sql<number | null>`max(${schema.product.leaseDays} + ${schema.product.graceDays})` })
            .from(schema.product);
          // Capped at the licence span: no licence outlives 90 days from its
          // issued_at (the issuer clamps), so a legacy product with a longer
          // lease + grace must not keep a retired key in the trusted set longer.
          retireAfter = new Date(issuedAt.getTime() + Math.min(days ?? DEFAULT_RETIRING_DAYS, MAX_RETIRING_DAYS) * DAY_MS);
        }

        const pair = generateSigningKeyPair();
        const keyId = newKeyId(issuedAt);
        // PEM first: a row pointing at a key that was never saved would make
        // every later licence unsignable, while an unreferenced file is harmless.
        await this.store.save(keyId, pair.privateKeyPem);
        writtenKeyId = keyId;

        if (expired.length > 0) {
          await tx
            .update(schema.signingKey)
            .set({ status: 'retired' })
            .where(inArray(schema.signingKey.id, expired.map((k) => k.id)));
        }
        if (previous) {
          const [moved] = await tx
            .update(schema.signingKey)
            .set({ status: 'retiring', activeUntil: issuedAt, retireAfter })
            .where(sql`${schema.signingKey.id} = ${previous.id} AND ${schema.signingKey.status} = 'active'`)
            .returning({ id: schema.signingKey.id });
          if (!moved) throw new Error('Integrity error: previous signing key changed during rotation');
        }
        await tx.insert(schema.signingKey).values({
          keyId,
          publicKey: pair.publicKey,
          activeFrom: issuedAt,
          activeUntil: null,
          status: 'active',
        });

        const entry = (k: { keyId: string; publicKey: string; activeFrom: Date }, until: Date | null): PublicKeyEntry => ({
          key_id: k.keyId,
          public_key: k.publicKey,
          active_from: k.activeFrom.toISOString(),
          active_until: until ? until.toISOString() : null,
        });
        const keys: PublicKeyEntry[] = [
          ...stillTrusted.map((k) => entry(k, k.activeUntil)),
          ...(previous ? [entry(previous, issuedAt)] : []),
          entry({ keyId, publicKey: pair.publicKey, activeFrom: issuedAt }, null),
        ].sort((a, b) => a.active_from.localeCompare(b.active_from));

        // Spec 5.1 rule 4: only an open-ended key already in the trusted set may
        // sign the next one. That is the previous active key, whose entry in the
        // set verifiers trust is still open-ended; the very first key has no
        // predecessor and signs itself (the root a product pins).
        const signer = previous
          ? { keyId: previous.keyId, privateKeyPem: await this.loadPem(previous.keyId, previous.publicKey) }
          : { keyId, privateKeyPem: pair.privateKeyPem };
        const envelope = signKeySet({ type: 'keyset', issued_at: issuedAt.toISOString(), keys }, signer);

        await tx.insert(schema.keySet).values({ issuedAt, envelope });
        await this.audit.record(tx, {
          actorType: 'operator',
          actorId: actor.id,
          action: 'key.rotate',
          entityType: 'signing_key',
          entityId: keyId,
          before: previous ? { keyId: previous.keyId, status: 'active' } : null,
          // Identifiers only, never key material.
          after: { newKeyId: keyId, retiringKeyId: previous ? previous.keyId : null },
          ip: actor.ip,
        });
        return { newKeyId: keyId };
      });
      this.rotationEpoch++;
      return result;
    } catch (err) {
      if (writtenKeyId && (await this.certainlyNotCommitted(writtenKeyId))) await this.store.discard(writtenKeyId);
      throw err;
    }
  }

  // Emergency drop of a compromised, already-rotated-out key: it leaves the
  // published set now instead of at the next rotation after retire_after. The
  // new set is signed by the current key (the only open-ended entry verifiers
  // trust, SPEC 5.1 rule 4) and published exactly like a rotation's. The
  // private PEM stays on disk as evidence; the operator removes it by hand.
  async revoke(actor: Actor, keyId: string): Promise<{ keyId: string; status: 'retired'; alreadyRetired: boolean }> {
    return withTransaction(this.db, async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(${KEY_ROTATION_LOCK})`);

      const [target] = await tx.select().from(schema.signingKey).where(eq(schema.signingKey.keyId, keyId));
      if (!target) throw new DomainError('key_not_found', 'Ključ nije pronađen.', 404);
      if (target.status === 'active') {
        throw new DomainError('key_is_current', 'Ovo je trenutni ključ za potpisivanje. Prvo rotirajte ključeve, pa opozovite stari.', 409);
      }
      if (target.status === 'retired') return { keyId, status: 'retired' as const, alreadyRetired: true };

      const [last] = await tx
        .select({ issuedAt: schema.keySet.issuedAt })
        .from(schema.keySet)
        .orderBy(desc(schema.keySet.issuedAt))
        .limit(1);
      const wall = this.clock();
      const issuedAt = last && last.issuedAt.getTime() + 1 > wall.getTime() ? new Date(last.issuedAt.getTime() + 1) : wall;

      const live = await tx
        .select()
        .from(schema.signingKey)
        .where(inArray(schema.signingKey.status, ['active', 'retiring']));
      const actives = live.filter((k) => k.status === 'active');
      if (actives.length !== 1) throw new Error('Integrity error: expected exactly one active signing key');
      const current = actives[0];

      await tx.update(schema.signingKey).set({ status: 'retired', retireAfter: issuedAt }).where(eq(schema.signingKey.id, target.id));

      const entry = (k: typeof current, until: Date | null): PublicKeyEntry => ({
        key_id: k.keyId,
        public_key: k.publicKey,
        active_from: k.activeFrom.toISOString(),
        active_until: until ? until.toISOString() : null,
      });
      const keys = [
        ...live.filter((k) => k.status === 'retiring' && k.id !== target.id).map((k) => entry(k, k.activeUntil)),
        entry(current, null),
      ].sort((a, b) => a.active_from.localeCompare(b.active_from));
      const privateKeyPem = await this.loadPem(current.keyId, current.publicKey);
      const envelope = signKeySet({ type: 'keyset', issued_at: issuedAt.toISOString(), keys }, { keyId: current.keyId, privateKeyPem });
      await tx.insert(schema.keySet).values({ issuedAt, envelope });

      // Licences signed by the dropped key stop verifying once gateways fetch the
      // set: re-issue for every active installation holding one, through the
      // outbox the worker already drains (one new revision per installation).
      const affected = await tx
        .selectDistinct({ subscriptionId: schema.installation.subscriptionId })
        .from(schema.license)
        .innerJoin(schema.installation, eq(schema.license.installationId, schema.installation.id))
        .where(and(eq(schema.license.keyId, keyId), eq(schema.installation.status, 'active')));
      for (const { subscriptionId } of affected) await enqueueOutbox(tx, 'subscription.changed', { subscriptionId });

      await this.audit.record(tx, {
        actorType: 'operator',
        actorId: actor.id,
        action: 'keys.revoke',
        entityType: 'signing_key',
        entityId: keyId,
        before: { keyId, status: target.status, retireAfter: target.retireAfter ? target.retireAfter.toISOString() : null },
        after: { keyId, status: 'retired', retireAfter: issuedAt.toISOString(), reissuedSubscriptions: affected.length },
        ip: actor.ip,
      });
      return { keyId, status: 'retired' as const, alreadyRetired: false };
    });
  }
}
