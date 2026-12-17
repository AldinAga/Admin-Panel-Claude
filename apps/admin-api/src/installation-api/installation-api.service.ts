import { Inject, Injectable, Logger } from '@nestjs/common';
import { and, desc, eq, max, sql } from 'drizzle-orm';
import type { LicenseEnvelope } from '@platform/licensing';
import { DomainError } from '../common/errors';
import { DB, Db, Tx, withTransaction } from '../db/database.module';
import * as schema from '../db/schema';
import { KEY_ROTATION_LOCK, KeysService } from '../keys/keys.service';
import { issueLicense } from '../licenses/license-issuer';
import { parseMetricTypes, type MetricType } from '../products/manifest';
import { TargetResolver } from '../releases/target-resolver';
import type { TargetView } from '../releases/releases.service';
import { parseHeartbeat } from './heartbeat-input';
import type { InstallationRow } from './installation-auth.guard';

// Subscription states that still earn a fresh lease. suspended and cancelled
// get their last licence back unchanged (their end is already in it).
const REFRESHABLE_STATUSES = ['trial', 'active', 'past_due'];
// Largest step a heartbeat seq may take above the stored one (poisoning guard, docs/installation-api.md).
const MAX_SEQ_JUMP = 1_000_000;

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
    private readonly targets: TargetResolver,
  ) {}

  private async latest(exec: Reader, installationId: string) {
    const [row] = await exec
      .select({ revision: schema.license.revision, envelope: schema.license.envelope, issuedAt: schema.license.issuedAt, validUntil: schema.license.validUntil })
      .from(schema.license)
      .where(eq(schema.license.installationId, installationId))
      .orderBy(desc(schema.license.revision))
      .limit(1);
    return row as { revision: number; envelope: LicenseEnvelope; issuedAt: Date; validUntil: Date } | undefined;
  }

  // Is a fresh lease due? Yes when the subscription still earns one, the
  // current licence has less than half of ITS OWN span left (or has run out), AND a new
  // licence could actually run longer: a licence already stopping at the end of
  // the paid period would otherwise be re-issued, identical, on every call. A
  // period that is extended later reaches the installation through the
  // subscription.changed outbox event.
  private async refreshDue(exec: Reader, installationId: string, current: { issuedAt: Date; validUntil: Date }, now: Date): Promise<boolean> {
    const [row] = await exec
      .select({
        status: schema.subscription.status,
        periodEnd: schema.subscription.currentPeriodEnd,
      })
      .from(schema.installation)
      .innerJoin(schema.subscription, eq(schema.subscription.id, schema.installation.subscriptionId))
      .innerJoin(schema.product, eq(schema.product.id, schema.subscription.productId))
      .where(eq(schema.installation.id, installationId));
    if (!row || !REFRESHABLE_STATUSES.includes(row.status)) return false;
    const { issuedAt, validUntil } = current;
    if (validUntil.getTime() >= row.periodEnd.getTime()) return false;
    // The licence's own span, not the product's lease_days: the issuer shortens
    // a lease to fit the 90-day span, and half of a lease longer than the licence
    // itself would put every call below the threshold, minting a revision per GET.
    return validUntil.getTime() - now.getTime() < (validUntil.getTime() - issuedAt.getTime()) / 2;
  }

  async currentLicense(installation: InstallationRow): Promise<CurrentLicense> {
    const first = await this.latest(this.db, installation.id);
    if (!first) throw new DomainError('license_not_found', 'Za ovu instalaciju još nije izdata licenca.', 404);

    let current = first;
    let refreshError: string | undefined;
    if (await this.refreshDue(this.db, installation.id, first, new Date())) {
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
  private async refresh(tx: Tx, installationId: string, seen: { revision: number; envelope: LicenseEnvelope; issuedAt: Date; validUntil: Date }) {
    await tx.execute(sql`SELECT pg_advisory_xact_lock_shared(${KEY_ROTATION_LOCK})`);
    await tx
      .select({ id: schema.installation.id })
      .from(schema.installation)
      .where(eq(schema.installation.id, installationId))
      .for('no key update');
    const latest = (await this.latest(tx, installationId)) ?? seen;
    if (!(await this.refreshDue(tx, installationId, latest, new Date()))) return latest;
    const issued = await issueLicense(tx, installationId, this.keys);
    return { revision: issued.revision, envelope: issued.envelope, issuedAt: new Date(issued.envelope.payload.issued_at), validUntil: new Date(issued.envelope.payload.valid_until) };
  }

  // The product's declared metric types: its newest manifest by created_at. A
  // product without a manifest declares none, so every metric is dropped.
  private async metricTypes(installation: InstallationRow): Promise<MetricType[]> {
    const [row] = await this.db
      .select({ content: schema.productManifest.content })
      .from(schema.productManifest)
      .innerJoin(schema.subscription, eq(schema.subscription.productId, schema.productManifest.productId))
      .where(eq(schema.subscription.id, installation.subscriptionId))
      .orderBy(desc(schema.productManifest.createdAt))
      .limit(1);
    const raw = (row?.content as { metric_types?: unknown } | undefined)?.metric_types;
    return parseMetricTypes(raw, [], true);
  }

  async heartbeat(installation: InstallationRow, body: unknown): Promise<{ serverTime: string; latestRevision: number | null; releaseChannel: string; target: TargetView | null; metricsDropped: number }> {
    const { fields, metrics, dropped } = parseHeartbeat(body, await this.metricTypes(installation));

    const latest = await withTransaction(this.db, async (tx) => {
      // The UPDATE is the guard: an installation revoked after authentication
      // but before this write is refused (and nothing is recorded), not stored
      // as alive. Fields that were not sent keep their column (undefined is
      // skipped by drizzle). silent_since belongs to the worker.
      // A seq at or below the stored one is a repeat of a beat already counted: only
      // the liveness stamp moves. The seq claim takes the row lock, so two copies
      // of one beat cannot both pass.
      let fresh = true;
      if (fields.seq !== undefined) {
        const claimed = await tx
          .update(schema.installation)
          .set({ lastHeartbeatSeq: fields.seq })
          .where(and(
            eq(schema.installation.id, installation.id),
            eq(schema.installation.status, 'active'),
            sql`(${schema.installation.lastHeartbeatSeq} IS NULL OR ${schema.installation.lastHeartbeatSeq} < ${fields.seq})`,
            // Poisoning guard: a seq far above the stored one would make every later honest beat a repeat.
            sql`${fields.seq} <= coalesce(${schema.installation.lastHeartbeatSeq}, 0) + ${MAX_SEQ_JUMP}`,
          ))
          .returning({ id: schema.installation.id });
        fresh = claimed.length > 0;
        if (!fresh) {
          const [cur] = await tx
            .select({ seq: schema.installation.lastHeartbeatSeq })
            .from(schema.installation)
            .where(and(eq(schema.installation.id, installation.id), eq(schema.installation.status, 'active')));
          if (cur && fields.seq > (cur.seq ?? 0) + MAX_SEQ_JUMP) {
            throw new DomainError('seq_out_of_range', `Polje "seq" ne sme biti veće od poslednje primljene vrednosti za više od ${MAX_SEQ_JUMP}.`, 422);
          }
        }
      }
      const updated = await tx
        .update(schema.installation)
        .set(fresh ? {
          version: fields.version,
          // clock_timestamp, not now(): a beat that waited on the row lock behind the silent sweep must
          // be stamped after the sweep's silent_since, or the recovery is missed for a beat.
          lastHeartbeatAt: sql`clock_timestamp()`,
          protocolVersion: fields.protocolVersion,
          lastBackupAt: fields.lastBackupAt,
          lastUpdateResult: fields.updateResult,
        } : { lastHeartbeatAt: sql`clock_timestamp()` })
        .where(and(eq(schema.installation.id, installation.id), eq(schema.installation.status, 'active')))
        .returning({ id: schema.installation.id });
      if (updated.length === 0) throw new DomainError('installation_revoked', 'Instalacija je opozvana.', 403);

      if (fresh) await tx.insert(schema.heartbeat).values({
        installationId: installation.id,
        version: fields.version,
        protocolVersion: fields.protocolVersion,
        uptimeSec: fields.uptimeSec,
        services: fields.services,
        lastBackupAt: fields.lastBackupAt,
        errorCount: fields.errorCount,
        updateResult: fields.updateResult,
        metrics,
        metricsDropped: dropped,
      });

      const [{ latest: revision }] = await tx
        .select({ latest: max(schema.license.revision) })
        .from(schema.license)
        .where(eq(schema.license.installationId, installation.id));
      return revision;
    });
    return {
      serverTime: new Date().toISOString(),
      latestRevision: latest ?? null,
      releaseChannel: installation.releaseChannel,
      // The guard loaded the row before this heartbeat, so a protocol version
      // reported now must be checked against the target now, not next time.
      target: await this.targets.resolve({ ...installation, protocolVersion: fields.protocolVersion ?? installation.protocolVersion }),
      metricsDropped: dropped,
    };
  }
}
