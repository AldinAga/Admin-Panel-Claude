import { Inject, Injectable, Logger } from '@nestjs/common';
import { and, desc, eq, max, or, sql } from 'drizzle-orm';
import type { LicenseEnvelope } from '@platform/licensing';
import { DomainError } from '../common/errors';
import { DB, Db, Tx, withTransaction } from '../db/database.module';
import * as schema from '../db/schema';
import { KEY_ROTATION_LOCK, KeysService } from '../keys/keys.service';
import { issueLicense, MAX_LICENSE_SPAN_MS } from '../licenses/license-issuer';
import { parseMetricTypes, type MetricType } from '../products/manifest';
import { TargetResolver } from '../releases/target-resolver';
import type { TargetView } from '../releases/releases.service';
import { parseHeartbeat } from './heartbeat-input';
import type { InstallationRow } from './installation-auth.guard';

// Subscription states that still earn a fresh lease by the clock. suspended and
// cancelled never do; they are re-issued only when the stored licence disagrees
// with the subscription (see refreshDue).
const REFRESHABLE_STATUSES = ['trial', 'active', 'past_due'];
const LAPSED_STATUSES = ['suspended', 'cancelled'];
// Largest step a heartbeat seq may take above the stored one (poisoning guard, docs/installation-api.md).
const MAX_SEQ_JUMP = 1_000_000;
const REFRESH_RETRY_MS = 60_000;
// A GET /v1/license re-signs a licence older than this (same term, new issued_at). Exported for specs.
export const LICENSE_FRESHNESS_MS = 3_600_000;
const DAY_MS = 86_400_000;
const REPEAT_WINDOW_MS = 5 * 60_000;
const MAX_FAILED_TRACKED = 10_000;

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

  // installation id -> last failed refresh. In memory and per process: a restart or a second
  // instance retries once, which is harmless. Bounded: expired entries are swept when it is full.
  // `repeats` counts consecutive failures of the same reason, code and subscription status; a status
  // refresh is held back only from the third call on (see ensureCurrent).
  // `epoch` is KeysService.rotationEpoch when the attempt began: a rotation since then ends the pause.
  private readonly failedAt = new Map<string, { at: number; code: string; reason: 'status' | 'lease'; subStatus: string; repeats: number; epoch: number }>();
  private markFailed(installationId: string, code: string, reason: 'status' | 'lease', subStatus: string, epoch = this.keys.rotationEpoch): void {
    const prev = this.failedAt.get(installationId);
    // "In a row" also means close in time: a failure hours ago does not count.
    const same = prev !== undefined && prev.reason === reason && prev.code === code && prev.subStatus === subStatus && prev.epoch === epoch && Date.now() - prev.at < REPEAT_WINDOW_MS;
    if (this.failedAt.size >= MAX_FAILED_TRACKED) {
      for (const [id, f] of this.failedAt) if (Date.now() - f.at >= REFRESH_RETRY_MS) this.failedAt.delete(id);
      if (this.failedAt.size >= MAX_FAILED_TRACKED) this.failedAt.clear();
    }
    this.failedAt.set(installationId, { at: Date.now(), code, reason, subStatus, repeats: same ? prev.repeats + 1 : 1, epoch });
  }

  private async latest(exec: Reader, installationId: string) {
    const [row] = await exec
      .select({ revision: schema.license.revision, envelope: schema.license.envelope, issuedAt: schema.license.issuedAt, validUntil: schema.license.validUntil })
      .from(schema.license)
      .where(eq(schema.license.installationId, installationId))
      .orderBy(desc(schema.license.revision))
      .limit(1);
    return row as { revision: number; envelope: LicenseEnvelope; issuedAt: Date; validUntil: Date } | undefined;
  }

  // Also due (keepTerm): a licence older than LICENSE_FRESHNESS_MS is re-signed with a new issued_at and the
  // same valid_until (see below); statusOnly (the heartbeat) never does this.
  //
  // Is a fresh lease due? Yes when the subscription still earns one, the
  // current licence has less than half of ITS OWN span left (or has run out), AND a new
  // licence could actually run longer: a licence already stopping at the end of
  // the paid period would otherwise be re-issued, identical, on every call. A
  // period that is extended later reaches the installation through the
  // subscription.changed outbox event.
  //
  // Before any of that: a licence whose status differs from the subscription's is
  // stale and is re-issued at once (suspended or cancelled after the last issue,
  // or paid again after a lapse), without waiting for the outbox worker. Loop-safe:
  // the issued payload copies the status. A stored suspended/cancelled licence of a
  // hard_lock product that still lists modules (signed before F3) is stale too; the
  // re-issue lists none. statusOnly (the heartbeat) skips the lease check.
  private async refreshDue(exec: Reader, installationId: string, current: { envelope: LicenseEnvelope; issuedAt: Date; validUntil: Date }, now: Date, statusOnly = false): Promise<{ reason: 'status' | 'lease'; subStatus: string; locks: boolean; keepTerm: boolean } | null> {
    const [row] = await exec
      .select({
        status: schema.subscription.status,
        periodEnd: schema.subscription.currentPeriodEnd,
        expiryMode: schema.product.defaultExpiryMode,
        leaseDays: schema.product.leaseDays,
        graceDays: schema.product.graceDays,
      })
      .from(schema.installation)
      .innerJoin(schema.subscription, eq(schema.subscription.id, schema.installation.subscriptionId))
      .innerJoin(schema.product, eq(schema.product.id, schema.subscription.productId))
      .where(eq(schema.installation.id, installationId));
    if (!row) return null;
    const stored = current.envelope.payload;
    // Would the licence this refresh issues take access away? suspended/cancelled always do; a trial, active
    // or past_due subscription does once its grace has ended (issueLicense: past grace and not safe_mode
    // means no modules). Such a refresh is never paused, like a suspend.
    const locks =
      LAPSED_STATUSES.includes(row.status) ||
      (row.expiryMode !== 'safe_mode' && row.periodEnd.getTime() + row.graceDays * DAY_MS < now.getTime());
    const status = (reason: 'status' | 'lease') => ({ reason, subStatus: row.status, locks, keepTerm: false });
    if (row.status !== stored.subscription_status) return status('status');
    // Signed by a key that has left the published set (revoked, or retired by a later rotation): a gateway refuses
    // it (unknown_key) and locks, so it is replaced now, by a GET or a heartbeat, without waiting for the outbox
    // event of the revocation. issueLicense signs with the active key, which is never 'retired', so this cannot
    // repeat. Only when an active key exists: without one nothing can be issued, so there is nothing to attempt
    // (no failed refresh on every call). An unknown key id (no row) is left alone: not a state this code can fix.
    const keyRows = await exec
      .select({ keyId: schema.signingKey.keyId, status: schema.signingKey.status })
      .from(schema.signingKey)
      .where(or(eq(schema.signingKey.keyId, current.envelope.key_id), eq(schema.signingKey.status, 'active')));
    if (keyRows.some((k) => k.keyId === current.envelope.key_id && k.status === 'retired') && keyRows.some((k) => k.status === 'active')) return status('status');
    if (LAPSED_STATUSES.includes(row.status)) return row.expiryMode !== 'safe_mode' && (stored.modules ?? []).length > 0 ? status('status') : null;
    if (statusOnly || !REFRESHABLE_STATUSES.includes(row.status)) return null;
    const { issuedAt, validUntil } = current;
    // The longest lease the issuer can grant this product (it shortens a lease to fit the 90-day span), not
    // the product's raw lease_days: half of a lease longer than the licence itself would put every call
    // below the threshold, minting a revision per GET. Not the stored licence's own span either: the
    // hourly re-sign below shrinks it (same valid_until, later issued_at) and would postpone the renewal.
    const span = Math.min(row.leaseDays * DAY_MS, MAX_LICENSE_SPAN_MS - row.graceDays * DAY_MS);
    if (validUntil.getTime() < row.periodEnd.getTime() && validUntil.getTime() - now.getTime() < span / 2) return status('lease');
    // Fresh issued_at: a client whose clock ran ahead can only recover (acceptTrustedTime) from a licence
    // signed recently. Same rights: the issuer keeps valid_until (and so grace_until) where it was. Not for
    // a licence that locks: its rights are decided by the clock and the verifier, nothing to re-sign.
    if (!locks && now.getTime() - issuedAt.getTime() >= LICENSE_FRESHNESS_MS) return { ...status('lease'), keepTerm: true };
    return null;
  }

  async currentLicense(installation: InstallationRow): Promise<CurrentLicense> {
    const first = await this.latest(this.db, installation.id);
    if (!first) throw new DomainError('license_not_found', 'Za ovu instalaciju još nije izdata licenca.', 404);

    const { current, refreshError } = await this.ensureCurrent(installation.id, first, false);
    return { revision: current.revision, envelope: current.envelope, refreshError };
  }

  private async ensureCurrent<L extends { revision: number; envelope: LicenseEnvelope; issuedAt: Date; validUntil: Date }>(
    installationId: string,
    first: L,
    statusOnly: boolean,
  ): Promise<{ current: L; refreshError?: string }> {
    const due = await this.refreshDue(this.db, installationId, first, new Date(), statusOnly);
    const failed = this.failedAt.get(installationId);
    if (!due) {
      // Nothing is due any more: a failed STATUS refresh is history. A heartbeat (statusOnly) never looks at
      // the lease, so for it "nothing due" says nothing about a failed lease refresh, which stays remembered.
      if (!statusOnly || failed?.reason === 'status') this.failedAt.delete(installationId);
      return { current: first };
    }
    const { reason, subStatus, locks } = due;
    const epoch = this.keys.rotationEpoch;
    // A refresh that just failed is not retried for this installation for a minute: a permanently
    // failing issue would otherwise open a transaction and a lock on every GET and heartbeat.
    // A refresh whose outcome is a lock (suspended or cancelled, or a subscription past its grace, see
    // refreshDue) is NEVER held back, whatever its reason: it is attempted on every call until it succeeds.
    // Any other refresh may be paused: a lease refresh after one failure, a status refresh only after it
    // failed twice in a row with the same code for the same status. A rotation in this process ends any pause.
    const held =
      !locks &&
      failed !== undefined &&
      failed.epoch === epoch &&
      Date.now() - failed.at < REFRESH_RETRY_MS &&
      failed.reason === reason &&
      (reason === 'lease' || (failed.repeats >= 2 && failed.subStatus === subStatus));
    if (held && failed) return { current: first, refreshError: failed.code };
    try {
      const current = (await withTransaction(this.db, (tx) => this.refresh(tx, installationId, first, statusOnly))) as L;
      this.failedAt.delete(installationId);
      return { current };
    } catch (err) {
      // Honest degradation: the installation keeps working on the licence it
      // has and is told why it did not get a new one. Anything that is not a
      // business-rule failure is a bug and stays a 500 (and is not remembered).
      if (!(err instanceof DomainError)) throw err;
      // Only a business-rule failure is remembered; a revision conflict is transient.
      if (err.code !== 'license_revision_conflict') this.markFailed(installationId, err.code, reason, subStatus, epoch);
      logger.warn(`Licence refresh for installation ${installationId} failed: ${err.code}`);
      return { current: first, refreshError: err.code };
    }
  }

  // Claim, don't check-then-write: the installation row is locked (in the same
  // order issueLicense uses) and the need is re-checked under that lock, so
  // parallel requests at the threshold produce ONE new revision, not one each.
  private async refresh(tx: Tx, installationId: string, seen: { revision: number; envelope: LicenseEnvelope; issuedAt: Date; validUntil: Date }, statusOnly: boolean) {
    await tx.execute(sql`SELECT pg_advisory_xact_lock_shared(${KEY_ROTATION_LOCK})`);
    await tx
      .select({ id: schema.installation.id })
      .from(schema.installation)
      .where(eq(schema.installation.id, installationId))
      .for('no key update');
    const latest = (await this.latest(tx, installationId)) ?? seen;
    const due = await this.refreshDue(tx, installationId, latest, new Date(), statusOnly);
    if (!due) return latest;
    // A freshness re-sign never moves the term later than the revision it replaces.
    const issued = await issueLicense(tx, installationId, this.keys, undefined, false, due.keepTerm ? latest.validUntil : undefined);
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

  // Decision F4 (21.12.2026): the heartbeat answers 200 for a suspended, cancelled or expired
  // subscription, and so does GET /v1/license. A beat is telemetry and liveness; the status
  // reaches the installation in its licence. Only a revoked installation is refused (403).
  async heartbeat(installation: InstallationRow, body: unknown): Promise<{ serverTime: string; latestRevision: number | null; releaseChannel: string; target: TargetView | null; metricsDropped: number }> {
    const { fields, metrics, dropped } = parseHeartbeat(body, await this.metricTypes(installation));

    await withTransaction(this.db, async (tx) => {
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
      // The only 403 of the heartbeat (decision F4): installation status, never subscription status.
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
    });

    // A subscription that changed status since the last licence gets its new licence now (status only,
    // not the lease check), so the revision below is already the higher one and the client fetches it.
    // After the beat's transaction: a revoked installation was refused above and never gets here.
    // The beat is already committed and heartbeat never failed because of issuing: an unexpected error
    // (db down, lock timeout, key decryption) is logged by name only and the normal answer still goes out.
    // No X-License-Refresh-Error signal here; the alert/outbox path is what catches a stuck re-issue.
    try {
      const held = await this.latest(this.db, installation.id);
      if (held) await this.ensureCurrent(installation.id, held, true);
    } catch (err) {
      if (err instanceof DomainError) throw err;
      logger.error(`Licence re-issue on heartbeat failed for installation ${installation.id}: ${err instanceof Error ? err.name : 'unknown'}`);
    }
    const [{ latest }] = await this.db
      .select({ latest: max(schema.license.revision) })
      .from(schema.license)
      .where(eq(schema.license.installationId, installation.id));
    return {
      serverTime: new Date().toISOString(),
      latestRevision: latest ?? null,
      releaseChannel: installation.releaseChannel,
      // The resolver reads the stored protocol itself, after this beat's write: a repeated seq (not stored)
      // is judged on the stored value, a fresh beat on the one it just reported.
      target: await this.targets.resolve(installation),
      metricsDropped: dropped,
    };
  }
}
