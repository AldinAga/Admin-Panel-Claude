import { Inject, Injectable, Logger } from '@nestjs/common';
import { and, desc, eq, max, sql } from 'drizzle-orm';
import type { LicenseEnvelope } from '@platform/licensing';
import { DomainError } from '../common/errors';
import { asRecord, rejectUnknownFields, requiredText } from '../common/validation';
import { DB, Db, Tx, withTransaction } from '../db/database.module';
import * as schema from '../db/schema';
import { KEY_ROTATION_LOCK, KeysService } from '../keys/keys.service';
import { issueLicense } from '../licenses/license-issuer';
import type { InstallationRow } from './installation-auth.guard';

const DAY_MS = 86_400_000;

// Subscription states that still earn a fresh lease. suspended and cancelled
// get their last licence back unchanged (their end is already in it).
const REFRESHABLE_STATUSES = ['trial', 'active', 'past_due'];

export interface CurrentLicense {
  revision: number;
  envelope: LicenseEnvelope;
  // Set when a refresh was due and failed; the licence is the previous one.
  refreshError?: string;
}

const logger = new Logger('InstallationApi');

type Reader = Pick<Db, 'select'>;

@Injectable()
export class InstallationApiService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly keys: KeysService,
  ) {}

  private async latest(exec: Reader, installationId: string) {
    const [row] = await exec
      .select({ revision: schema.license.revision, envelope: schema.license.envelope, validUntil: schema.license.validUntil })
      .from(schema.license)
      .where(eq(schema.license.installationId, installationId))
      .orderBy(desc(schema.license.revision))
      .limit(1);
    return row as { revision: number; envelope: LicenseEnvelope; validUntil: Date } | undefined;
  }

  // Is a fresh lease due? Yes when the subscription still earns one, the
  // current licence has less than half a lease left (or has run out), AND a new
  // licence could actually run longer: a licence already stopping at the end of
  // the paid period would otherwise be re-issued, identical, on every call. A
  // period that is extended later reaches the installation through the
  // subscription.changed outbox event.
  private async refreshDue(exec: Reader, installationId: string, validUntil: Date, now: Date): Promise<boolean> {
    const [row] = await exec
      .select({
        status: schema.subscription.status,
        periodEnd: schema.subscription.currentPeriodEnd,
        leaseDays: schema.product.leaseDays,
      })
      .from(schema.installation)
      .innerJoin(schema.subscription, eq(schema.subscription.id, schema.installation.subscriptionId))
      .innerJoin(schema.product, eq(schema.product.id, schema.subscription.productId))
      .where(eq(schema.installation.id, installationId));
    if (!row || !REFRESHABLE_STATUSES.includes(row.status)) return false;
    if (validUntil.getTime() >= row.periodEnd.getTime()) return false;
    return validUntil.getTime() - now.getTime() < (row.leaseDays * DAY_MS) / 2;
  }

  async currentLicense(installation: InstallationRow): Promise<CurrentLicense> {
    const first = await this.latest(this.db, installation.id);
    if (!first) throw new DomainError('license_not_found', 'Za ovu instalaciju još nije izdata licenca.', 404);

    let current = first;
    let refreshError: string | undefined;
    if (await this.refreshDue(this.db, installation.id, first.validUntil, new Date())) {
      try {
        current = await withTransaction(this.db, (tx) => this.refresh(tx, installation.id, first));
      } catch (err) {
        // Honest degradation: the installation keeps working on the licence it
        // has and is told why it did not get a new one. Anything that is not a
        // business-rule failure is a bug and stays a 500.
        if (!(err instanceof DomainError)) throw err;
        refreshError = err.code;
        logger.warn(`Licence refresh for installation ${installation.id} failed: ${err.code}`);
      }
    }
    return { revision: current.revision, envelope: current.envelope, refreshError };
  }

  // Claim, don't check-then-write: the installation row is locked (in the same
  // order issueLicense uses) and the need is re-checked under that lock, so
  // parallel requests at the threshold produce ONE new revision, not one each.
  private async refresh(tx: Tx, installationId: string, seen: { revision: number; envelope: LicenseEnvelope; validUntil: Date }) {
    await tx.execute(sql`SELECT pg_advisory_xact_lock_shared(${KEY_ROTATION_LOCK})`);
    await tx
      .select({ id: schema.installation.id })
      .from(schema.installation)
      .where(eq(schema.installation.id, installationId))
      .for('no key update');
    const latest = (await this.latest(tx, installationId)) ?? seen;
    if (!(await this.refreshDue(tx, installationId, latest.validUntil, new Date()))) return latest;
    const issued = await issueLicense(tx, installationId, this.keys);
    return { revision: issued.revision, envelope: issued.envelope, validUntil: new Date(issued.envelope.payload.valid_until) };
  }

  async heartbeat(installation: InstallationRow, body: unknown): Promise<{ serverTime: string; latestRevision: number | null }> {
    const b = asRecord(body);
    rejectUnknownFields(b, ['version']);
    const version = requiredText('version', b.version, 64);

    // The UPDATE is the guard: an installation revoked after authentication
    // but before this write is refused, not recorded as alive.
    const updated = await this.db
      .update(schema.installation)
      .set({ version, lastHeartbeatAt: sql`now()` })
      .where(and(eq(schema.installation.id, installation.id), eq(schema.installation.status, 'active')))
      .returning({ id: schema.installation.id });
    if (updated.length === 0) throw new DomainError('installation_revoked', 'Instalacija je opozvana.', 403);

    const [{ latest }] = await this.db
      .select({ latest: max(schema.license.revision) })
      .from(schema.license)
      .where(eq(schema.license.installationId, installation.id));
    return { serverTime: new Date().toISOString(), latestRevision: latest ?? null };
  }
}
