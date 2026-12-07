import { Inject, Injectable } from '@nestjs/common';
import { SQL, sql } from 'drizzle-orm';
import { DomainError } from '../common/errors';
import { encodeSeqCursor, parseCursor, parseLimit, parseSeqCursor, single, toPage } from '../common/pagination';
import { UUID } from '../common/validation';
import { parseSilentAfterMinutes } from '../config';
import { DB, Db } from '../db/database.module';
import { silentPredicate } from './silent';

// Wire contract of phase 3 (plan, "Wire contract"). Task 3 fills in the bodies.
export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

export interface FleetItem {
  installationId: string;
  name: string;
  clientId: string;
  clientName: string;
  productId: string;
  productKey: string;
  kind: string;
  status: string;
  version: string | null;
  releaseChannel: string;
  protocolVersion: number | null;
  lastHeartbeatAt: string | null;
  silentSince: string | null;
  lastBackupAt: string | null;
  lastUpdateResult: Record<string, unknown> | null;
  latestValidUntil: string | null;
  targetVersion: string | null;
  warnings: string[];
}

export interface HeartbeatItem {
  id: number;
  receivedAt: string;
  version: string;
  protocolVersion: number | null;
  uptimeSec: number | null;
  services: Record<string, unknown> | null;
  lastBackupAt: string | null;
  errorCount: number | null;
  updateResult: Record<string, unknown> | null;
  metrics: Record<string, unknown>;
  metricsDropped: number;
}

export interface HeartbeatDailyPoint {
  day: string;
  beats: number;
  uptimeShare: number;
  errorCount: number;
  lastVersion: string;
  lastBackupAt: string | null;
}

export interface HeartbeatDaily {
  days: number;
  points: HeartbeatDailyPoint[];
}

export interface SilentEventItem {
  id: string;
  installationId: string;
  installationName: string;
  clientName: string;
  kind: 'silent' | 'recovered';
  lastHeartbeatAt: string | null;
  notifyError: string | null;
  createdAt: string;
}

// Thresholds of D9; constants, not env.
const STALE_BACKUP_HOURS = 48;
const LEASE_EXPIRING_DAYS = 7;
const STATES = ['all', 'silent', 'ok'] as const;
const WARNINGS = ['silent', 'stale_backup', 'old_version', 'lease_expiring'] as const;
type Warning = (typeof WARNINGS)[number];
const DAILY_DAYS = [30, 90, 730];
const DAILY_BEATS = 288; // one heartbeat per 5 minutes (D15)

const invalid = (message: string) => new DomainError('validation_error', message, 400);
const notFound = () => new DomainError('installation_not_found', 'Instalacija nije pronađena.', 404);
const iso = (v: unknown): string | null => (v == null ? null : new Date(v as string | Date).toISOString());

function uuidFilter(name: string, raw: unknown): string | undefined {
  const v = single(name, raw);
  if (v === undefined) return undefined;
  if (!UUID.test(v)) throw invalid(`Parametar "${name}" mora biti ispravan identifikator.`);
  return v;
}

// Plain x.y.z only, the same shape isSemver accepts, so the int[] cast below
// can never fail on a stray version string.
const SEMVER_SQL = '^(0|[1-9][0-9]{0,8})(\\.(0|[1-9][0-9]{0,8})){2}$';

type Row = {
  id: string;
  name: string;
  client_id: string;
  client_name: string;
  product_id: string;
  product_key: string;
  kind: string;
  status: string;
  version: string | null;
  release_channel: string;
  protocol_version: number | null;
  last_heartbeat_at: unknown;
  silent_since: unknown;
  last_backup_at: unknown;
  last_update_result: Record<string, unknown> | null;
  valid_until: unknown;
  target_version: string | null;
  ts: string;
  w_silent: boolean;
  w_stale_backup: boolean;
  w_old_version: boolean;
  w_lease_expiring: boolean;
};

@Injectable()
export class FleetService {
  constructor(@Inject(DB) private readonly db: Db) {}

  // One query builds the item and every warning, so a warning filter is the
  // very expression that produces the label and cursor pages stay stable.
  private async fleetRows(where: SQL[], limit: number): Promise<Row[]> {
    const minutes = parseSilentAfterMinutes(process.env);
    const i = sql`i`;
    const conds = sql.join([sql`true`, ...where], sql` AND `);
    return (
      await this.db.execute<Row>(sql`
      SELECT i.id, i.name, c.id AS client_id, c.name AS client_name, p.id AS product_id, p.key AS product_key,
             i.kind, i.status, i.version, i.release_channel, i.protocol_version, i.last_heartbeat_at, i.silent_since,
             i.last_backup_at, i.last_update_result, lic.valid_until, tv.version AS target_version, i.created_at::text AS ts,
             ${silentPredicate(i, minutes)} AS w_silent,
             (i.last_heartbeat_at IS NOT NULL
               AND (i.last_backup_at IS NULL OR i.last_backup_at < now() - make_interval(hours => ${STALE_BACKUP_HOURS}))) AS w_stale_backup,
             (CASE WHEN i.version ~ ${SEMVER_SQL} AND newest.v IS NOT NULL
                   THEN string_to_array(i.version, '.')::int[] < newest.v ELSE false END) AS w_old_version,
             coalesce(lic.valid_until < now() + make_interval(days => ${LEASE_EXPIRING_DAYS}), false) AS w_lease_expiring
      FROM installation i
      JOIN subscription s ON s.id = i.subscription_id
      JOIN client c ON c.id = s.client_id
      JOIN product p ON p.id = s.product_id
      LEFT JOIN LATERAL (SELECT l.valid_until FROM license l WHERE l.installation_id = i.id ORDER BY l.revision DESC LIMIT 1) lic ON true
      LEFT JOIN LATERAL (
        SELECT r.version FROM release_target t JOIN release r ON r.id = t.release_id
        WHERE t.installation_id = i.id OR (t.installation_id IS NULL AND t.product_id = p.id AND t.channel = i.release_channel)
        ORDER BY (t.installation_id IS NOT NULL) DESC LIMIT 1) tv ON true
      LEFT JOIN LATERAL (
        SELECT max(string_to_array(r.version, '.')::int[]) AS v FROM release r
        WHERE r.product_id = p.id AND r.channel = 'stable' AND r.version ~ ${SEMVER_SQL}) newest ON true
      WHERE ${conds}
      ORDER BY i.created_at DESC, i.id DESC
      LIMIT ${limit}`)
    ).rows;
  }

  private item(r: Row): FleetItem {
    const warnings: Warning[] = [];
    if (r.w_silent) warnings.push('silent');
    if (r.w_stale_backup) warnings.push('stale_backup');
    if (r.w_old_version) warnings.push('old_version');
    if (r.w_lease_expiring) warnings.push('lease_expiring');
    return {
      installationId: r.id,
      name: r.name,
      clientId: r.client_id,
      clientName: r.client_name,
      productId: r.product_id,
      productKey: r.product_key,
      kind: r.kind,
      status: r.status,
      version: r.version,
      releaseChannel: r.release_channel,
      protocolVersion: r.protocol_version,
      lastHeartbeatAt: iso(r.last_heartbeat_at),
      silentSince: iso(r.silent_since),
      lastBackupAt: iso(r.last_backup_at),
      lastUpdateResult: r.last_update_result,
      latestValidUntil: iso(r.valid_until),
      targetVersion: r.target_version,
      warnings,
    };
  }

  async list(query: Record<string, unknown>): Promise<Page<FleetItem>> {
    const limit = parseLimit(query.limit);
    const cursor = parseCursor(query.cursor);
    const productId = uuidFilter('productId', query.productId);
    const state = single('state', query.state) ?? 'all';
    if (!(STATES as readonly string[]).includes(state)) throw invalid('Stanje mora biti "all", "silent" ili "ok".');
    const warning = single('warning', query.warning);
    if (warning !== undefined && !(WARNINGS as readonly string[]).includes(warning)) {
      throw invalid('Upozorenje mora biti "silent", "stale_backup", "old_version" ili "lease_expiring".');
    }
    const minutes = parseSilentAfterMinutes(process.env);
    const silent = silentPredicate(sql`i`, minutes);
    const where: SQL[] = [];
    if (productId) where.push(sql`p.id = ${productId}`);
    if (state === 'silent') where.push(silent);
    if (state === 'ok') where.push(sql`(i.status = 'active' AND NOT ${silent})`);
    if (warning) where.push(this.warningFilter(warning as Warning, minutes));
    if (cursor) where.push(sql`(i.created_at, i.id) < (${cursor.ts}::timestamptz, ${cursor.id}::uuid)`);
    const rows = await this.fleetRows(where, limit + 1);
    return toPage(
      rows.map((r) => ({ item: this.item(r), ts: r.ts, id: r.id })),
      limit,
    );
  }

  // Mirrors the w_* expressions in fleetRows; kept next to it on purpose.
  private warningFilter(w: Warning, minutes: number): SQL {
    switch (w) {
      case 'silent':
        return silentPredicate(sql`i`, minutes);
      case 'stale_backup':
        return sql`(i.last_heartbeat_at IS NOT NULL AND (i.last_backup_at IS NULL OR i.last_backup_at < now() - make_interval(hours => ${STALE_BACKUP_HOURS})))`;
      case 'old_version':
        // CASE is the only construct PostgreSQL guarantees to evaluate in order: the ::int[] cast must not see a non-semver version.
        return sql`(CASE WHEN i.version ~ ${SEMVER_SQL}
          THEN string_to_array(i.version, '.')::int[] < (
            SELECT max(string_to_array(r.version, '.')::int[]) FROM release r
            WHERE r.product_id = p.id AND r.channel = 'stable' AND r.version ~ ${SEMVER_SQL})
          ELSE false END)`;
      case 'lease_expiring':
        return sql`coalesce((SELECT l.valid_until FROM license l WHERE l.installation_id = i.id ORDER BY l.revision DESC LIMIT 1)
          < now() + make_interval(days => ${LEASE_EXPIRING_DAYS}), false)`;
    }
  }

  async get(installationId: string): Promise<FleetItem> {
    if (!UUID.test(installationId)) throw notFound();
    const [row] = await this.fleetRows([sql`i.id = ${installationId}`], 1);
    if (!row) throw notFound();
    return this.item(row);
  }

  private async requireInstallation(id: string): Promise<void> {
    if (!UUID.test(id)) throw notFound();
    const { rows } = await this.db.execute(sql`SELECT 1 FROM installation WHERE id = ${id}`);
    if (rows.length === 0) throw notFound();
  }

  async heartbeats(installationId: string, query: Record<string, unknown>): Promise<Page<HeartbeatItem>> {
    const limit = parseLimit(query.limit);
    const before = parseSeqCursor(query.cursor);
    await this.requireInstallation(installationId);
    const { rows } = await this.db.execute<Record<string, any>>(sql`
      SELECT id, received_at, version, protocol_version, uptime_sec, services, last_backup_at, error_count, update_result, metrics, metrics_dropped
      FROM heartbeat
      WHERE installation_id = ${installationId} ${before === undefined ? sql`` : sql`AND id < ${before}`}
      ORDER BY id DESC LIMIT ${limit + 1}`);
    const page = rows.slice(0, limit);
    return {
      items: page.map((r) => ({
        id: Number(r.id),
        receivedAt: iso(r.received_at)!,
        version: r.version,
        protocolVersion: r.protocol_version,
        uptimeSec: r.uptime_sec === null ? null : Number(r.uptime_sec),
        services: r.services,
        lastBackupAt: iso(r.last_backup_at),
        errorCount: r.error_count,
        updateResult: r.update_result,
        metrics: r.metrics ?? {},
        metricsDropped: r.metrics_dropped,
      })),
      nextCursor: rows.length > limit ? encodeSeqCursor(Number(page[page.length - 1].id)) : null,
    };
  }

  async heartbeatsDaily(installationId: string, query: Record<string, unknown>): Promise<HeartbeatDaily> {
    const raw = single('days', query.days);
    const days = raw !== undefined && /^\d+$/.test(raw) ? Number(raw) : NaN;
    if (!DAILY_DAYS.includes(days)) throw invalid('Parametar "days" mora biti 30, 90 ili 730.');
    await this.requireInstallation(installationId);
    const { rows } = await this.db.execute<Record<string, any>>(sql`
      SELECT to_char(day, 'YYYY-MM-DD') AS day, beats, error_count, last_version, last_backup_at
      FROM heartbeat_daily
      WHERE installation_id = ${installationId} AND day > (now() AT TIME ZONE 'UTC')::date - ${days}::int
      ORDER BY day`);
    return {
      days,
      points: rows.map((r) => ({
        day: r.day,
        beats: r.beats,
        uptimeShare: Math.min(1, r.beats / DAILY_BEATS),
        errorCount: r.error_count,
        lastVersion: r.last_version,
        lastBackupAt: iso(r.last_backup_at),
      })),
    };
  }

  async silentEvents(query: Record<string, unknown>): Promise<Page<SilentEventItem>> {
    const limit = parseLimit(query.limit);
    const cursor = parseCursor(query.cursor);
    const installationId = uuidFilter('installationId', query.installationId);
    const { rows } = await this.db.execute<Record<string, any>>(sql`
      SELECT e.id, e.installation_id, i.name AS installation_name, c.name AS client_name, e.kind,
             e.last_heartbeat_at, e.notify_error, e.created_at, e.created_at::text AS ts
      FROM silent_event e
      JOIN installation i ON i.id = e.installation_id
      JOIN subscription s ON s.id = i.subscription_id
      JOIN client c ON c.id = s.client_id
      WHERE true
        ${installationId ? sql`AND e.installation_id = ${installationId}` : sql``}
        ${cursor ? sql`AND (e.created_at, e.id) < (${cursor.ts}::timestamptz, ${cursor.id}::uuid)` : sql``}
      ORDER BY e.created_at DESC, e.id DESC
      LIMIT ${limit + 1}`);
    return toPage(
      rows.map((r) => ({
        item: {
          id: r.id,
          installationId: r.installation_id,
          installationName: r.installation_name,
          clientName: r.client_name,
          kind: r.kind,
          lastHeartbeatAt: iso(r.last_heartbeat_at),
          notifyError: r.notify_error,
          createdAt: iso(r.created_at)!,
        },
        ts: r.ts,
        id: r.id,
      })),
      limit,
    );
  }
}
