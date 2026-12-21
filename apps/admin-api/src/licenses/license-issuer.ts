import { Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { desc, eq, sql } from 'drizzle-orm';
import { signLicense, type LicenseEnvelope, type LicensePayload, type Signer } from '@platform/licensing';
import { DomainError } from '../common/errors';
import { isUniqueViolationOn } from '../common/validation';
import { Db, Tx } from '../db/database.module';
import * as schema from '../db/schema';
import { KEY_ROTATION_LOCK } from '../keys/keys.service';
import { storedSubscriptionRights } from '../plans/subscription-rights';

const DAY_MS = 86_400_000;
// SDK default for evaluateLicense's maxLicenseSpanMs. Installations verify with
// this unless the product configures more, so we never issue beyond it.
export const MAX_LICENSE_SPAN_MS = 90 * DAY_MS;
const MAX_REVISION_ATTEMPTS = 3;
const REVISION_CONSTRAINT = 'license_installation_id_revision_key';

const logger = new Logger('LicenseIssuer');

// The only thing the issuer needs from KeysService; keeps it testable and lets
// the worker build it without the HTTP layer.
export interface SignerSource {
  currentSigner(exec?: Pick<Db, 'select'>): Promise<Signer & { activeFrom: Date }>;
}

// Builds, signs and stores the next revision of an installation's licence in
// the CALLER's transaction, so a revision number is never consumed by a
// licence that did not commit.
//
// `now` is read only after the shared rotation lock is held (unless a caller,
// i.e. a test, pins it): a rotation that committed while we waited must not
// leave us stamping issued_at before the new key's active_from, and a rotation
// cannot start between reading the signer and committing the licence.
export async function issueLicense(
  tx: Tx,
  installationId: string,
  keys: SignerSource,
  now?: Date,
  unchangedSince?: Date,
): Promise<{ revision: number; envelope: LicenseEnvelope }> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock_shared(${KEY_ROTATION_LOCK})`);
  // NO KEY UPDATE: issuances for one installation queue behind each other (so
  // the revision read below is not racing), and a concurrent revoke waits for
  // this issuance instead of being overtaken. It does not block the KEY SHARE
  // that foreign keys on the installation take, unlike FOR UPDATE.
  const [inst] = await tx
    .select()
    .from(schema.installation)
    .where(eq(schema.installation.id, installationId))
    .for('no key update');
  if (!inst) throw new DomainError('installation_not_found', 'Instalacija nije pronađena.', 404);
  if (inst.status !== 'active') {
    throw new DomainError('installation_not_active', 'Instalacija nije aktivna i ne može dobiti licencu.', 409);
  }

  const [sub] = await tx.select().from(schema.subscription).where(eq(schema.subscription.id, inst.subscriptionId));
  if (!sub) throw new Error('Integrity error: installation without subscription');
  const [prod] = await tx.select().from(schema.product).where(eq(schema.product.id, sub.productId));
  if (!prod) throw new Error('Integrity error: subscription without product');

  const signer = await keys.currentSigner(tx);
  // Never earlier than the signer's own start: under clock skew (or a pinned
  // clock) an issued_at before active_from would make the key unknown to every
  // verifier, permanently.
  const requested = now ?? new Date();
  const at = requested.getTime() < signer.activeFrom.getTime() ? signer.activeFrom : requested;

  if (sub.currentPeriodEnd.getTime() <= at.getTime()) {
    logger.warn(`Subscription ${sub.id}: period already ended at ${sub.currentPeriodEnd.toISOString()}; licence for installation ${installationId} is issued already expired`);
  }
  const lease = new Date(at.getTime() + prod.leaseDays * DAY_MS);
  let validUntil = sub.currentPeriodEnd.getTime() < lease.getTime() ? sub.currentPeriodEnd : lease;
  const graceMs = prod.graceDays * DAY_MS;
  // Verifiers reject grace_until - issued_at beyond the span limit, which would
  // lock the installation. Shorten the lease rather than issue such a licence.
  if (validUntil.getTime() + graceMs - at.getTime() > MAX_LICENSE_SPAN_MS) {
    const clamped = new Date(at.getTime() + MAX_LICENSE_SPAN_MS - graceMs);
    logger.warn(
      `Product "${prod.key}": lease ${prod.leaseDays} d + grace ${prod.graceDays} d exceed the ${MAX_LICENSE_SPAN_MS / DAY_MS}-day licence span; valid_until clamped to ${clamped.toISOString()}`,
    );
    validUntil = clamped;
  }
  const graceUntil = new Date(validUntil.getTime() + graceMs);

  // A licence for a subscription that is already over (suspended, cancelled, or
  // past its grace at issue time) of a product whose expiry mode
  // (product.default_expiry_mode) is anything but safe_mode carries no rights: a
  // consumer that reads payload.modules without running the verifier gets nothing.
  // An unknown mode value therefore fails closed. The rights are not even
  // computed, so a drifted catalogue cannot block the licence that takes access
  // away. safe_mode products keep theirs: the safe-mode allow-list is checked
  // against modules. For a suspended or cancelled safe_mode subscription the
  // rights are still computed (there is no stored grant to reuse without the
  // catalogue), but if the catalogue has drifted (422) the licence is issued with
  // empty rights instead of failing. Past grace by the clock, safe_mode computes
  // as before. "Past grace" is strictly after grace_until: the verifier says GRACE
  // up to and including it.
  // Limit: a licence that lapses only by the clock after issue still lists its
  // modules, it is already signed; the verifier is the authority there.
  const ended = sub.status === 'suspended' || sub.status === 'cancelled';
  const lapsed = ended || at.getTime() > graceUntil.getTime();
  const noRights: Awaited<ReturnType<typeof storedSubscriptionRights>> = { modules: [], limits: {} };
  let rights = noRights;
  if (!(lapsed && prod.defaultExpiryMode !== 'safe_mode')) {
    try {
      rights = await storedSubscriptionRights(tx, sub);
    } catch (err) {
      if (!(ended && err instanceof DomainError && err.status === 422)) throw err;
      logger.warn(`Subscription ${sub.id}: catalogue drift (${err.code}); ${sub.status} licence for installation ${installationId} is issued without rights`);
    }
  }

  // The outbox worker passes the event's creation time: a revision issued since then (a GET or
  // heartbeat re-issue) that already says what this one would is returned, not duplicated.
  if (unchangedSince) {
    const [last] = await tx
      .select({ revision: schema.license.revision, envelope: schema.license.envelope, issuedAt: schema.license.issuedAt, validUntil: schema.license.validUntil })
      .from(schema.license)
      .where(eq(schema.license.installationId, installationId))
      .orderBy(desc(schema.license.revision))
      .limit(1);
    const p = last?.envelope.payload;
    if (
      last && p &&
      last.issuedAt.getTime() >= unchangedSince.getTime() &&
      p.subscription_status === sub.status &&
      JSON.stringify(p.modules) === JSON.stringify(rights.modules) &&
      JSON.stringify(p.limits) === JSON.stringify(rights.limits) &&
      last.validUntil.getTime() >= Math.min(sub.currentPeriodEnd.getTime(), unchangedSince.getTime() + prod.leaseDays * DAY_MS)
    ) {
      return { revision: last.revision, envelope: last.envelope };
    }
  }

  for (let attempt = 1; ; attempt++) {
    const [{ next }] = (
      await tx.execute<{ next: number }>(
        sql`SELECT coalesce(max(revision), 0) + 1 AS next FROM license WHERE installation_id = ${installationId}`,
      )
    ).rows;
    const revision = Number(next);
    const licenseId = randomUUID();
    const payload: LicensePayload = {
      type: 'license',
      license_id: licenseId,
      revision,
      client_id: sub.clientId,
      product: prod.key,
      installation_id: installationId,
      // suspended/cancelled are copied: the verifier treats them as EXPIRED.
      subscription_status: sub.status as LicensePayload['subscription_status'],
      modules: rights.modules,
      limits: rights.limits,
      issued_at: at.toISOString(),
      valid_until: validUntil.toISOString(),
      grace_until: graceUntil.toISOString(),
      expiry_mode: prod.defaultExpiryMode as LicensePayload['expiry_mode'],
      claims: {},
    };
    const envelope = signLicense(payload, signer);
    try {
      // A savepoint: a unique violation aborts the enclosing transaction in
      // Postgres, so the retry needs the failed INSERT rolled back on its own.
      await tx.transaction((sp) =>
        sp.insert(schema.license).values({
          id: licenseId,
          installationId,
          revision,
          payload,
          envelope,
          keyId: signer.keyId,
          issuedAt: at,
          validUntil,
        }),
      );
      return { revision, envelope };
    } catch (err) {
      // Another issuance for this installation took the number first; sign
      // again with the next one (the number is inside the signed bytes).
      if (!isUniqueViolationOn(err, REVISION_CONSTRAINT)) throw err;
      if (attempt >= MAX_REVISION_ATTEMPTS) {
        throw new DomainError('license_revision_conflict', 'Licenca se trenutno ne može izdati zbog istovremene izmene. Pokušajte ponovo.', 409);
      }
    }
  }
}
