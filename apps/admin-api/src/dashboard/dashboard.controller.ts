import { Controller, Get, Inject, Injectable, Module, Query, UseGuards } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { alertChannelFromEnv } from '../alerts/alert-config';
import { ABANDONED_PREFIX } from '../alerts/alert-store';
import { readBackupStatus } from '../alerts/backup-status';
import { single } from '../common/pagination';
import { DomainError } from '../common/errors';
import { parseSilentAfterMinutes } from '../config';
import { DB, Db } from '../db/database.module';
import { silentPredicate } from '../fleet/silent';
import { OperatorAuthGuard } from '../operators/operator-auth.guard';
import { OperatorsModule } from '../operators/operators.module';
import { RequirePermission } from '../operators/permissions';
import { STUCK_AFTER_ATTEMPTS } from '../outbox/stuck';

export interface DashboardView {
  clients: { active: number; archived: number };
  subscriptions: Array<{ productKey: string; trial: number; active: number; pastDue: number; suspended: number }>;
  installations: { pending: number; active: number; revoked: number; silent: number; silentAfterMinutes: number };
  // `pending` is every unprocessed event; `stuck` is the subset that has failed
  // STUCK_AFTER_ATTEMPTS times or more.
  outbox: { pending: number; stuck: number };
  keys: { activeKeyId: string | null; lastRotationAt: string | null };
  // `undelivered` includes abandoned alerts. `gaveUp` counts alerts on the slower retry schedule.
  // `channel` is 'off' when ALERT_PROVIDER is noop: nothing is sent at all.
  alerts: { channel: 'on' | 'off'; undelivered: number; gaveUp: number; abandoned: number };
}

export const TREND_DAYS = [7, 30] as const;
export type TrendDays = (typeof TREND_DAYS)[number];

export interface TrendTotals {
  clientsActive: number;
  subscriptionsLive: number;
  installationsActive: number;
}

export interface TrendsView {
  days: TrendDays;
  // One point per UTC day, oldest first, the last being today.
  series: { [K in keyof TrendTotals]: number[] };
  // The same totals at the end of the day before the window, so a delta over the whole window is exact.
  previous: TrendTotals;
  byProduct: Array<{ productKey: string; name: string; live: number[] }>;
}

const invalidDays = () => new DomainError('validation_error', 'Parametar "days" mora biti 7 ili 30.', 400);

export function parseTrendDays(raw: unknown): TrendDays {
  const v = single('days', raw);
  if (v === undefined) throw invalidDays();
  if (v === '7') return 7;
  if (v === '30') return 30;
  throw invalidDays();
}

// One aggregate query per area (no per-row lookups), so the cost does not grow
// with the number of clients or subscriptions. Read-only: nothing is written or
// audited.
@Injectable()
export class DashboardService {
  constructor(@Inject(DB) private readonly db: Db) {}

  async summary(): Promise<DashboardView> {
    const silentAfterMinutes = parseSilentAfterMinutes(process.env);
    const [clients, subs, installs, outbox, activeKey, rotation, alerts] = await Promise.all([
      this.db.execute<{ active: number; archived: number }>(sql`
        SELECT count(*) FILTER (WHERE status = 'active')::int AS active,
               count(*) FILTER (WHERE status = 'archived')::int AS archived
        FROM client`),
      // LEFT JOIN so a product nobody subscribed to yet still shows, with zeros.
      this.db.execute<{ product_key: string; trial: number; active: number; past_due: number; suspended: number }>(sql`
        SELECT p.key AS product_key,
               count(s.id) FILTER (WHERE s.status = 'trial')::int AS trial,
               count(s.id) FILTER (WHERE s.status = 'active')::int AS active,
               count(s.id) FILTER (WHERE s.status = 'past_due')::int AS past_due,
               count(s.id) FILTER (WHERE s.status = 'suspended')::int AS suspended
        FROM product p LEFT JOIN subscription s ON s.product_id = p.id
        GROUP BY p.id, p.key
        ORDER BY p.key`),
      // "Silent" is the shared predicate of fleet/silent.ts (database clock, the same one
      // that stamps heartbeats, so an app server with a skewed clock cannot misreport it).
      this.db.execute<{ pending: number; active: number; revoked: number; silent: number }>(sql`
        SELECT count(*) FILTER (WHERE status = 'pending')::int AS pending,
               count(*) FILTER (WHERE status = 'active')::int AS active,
               count(*) FILTER (WHERE status = 'revoked')::int AS revoked,
               count(*) FILTER (WHERE ${silentPredicate(sql`installation`, silentAfterMinutes)})::int AS silent
        FROM installation`),
      this.db.execute<{ pending: number; stuck: number }>(sql`
        SELECT count(*)::int AS pending,
               count(*) FILTER (WHERE attempts >= ${STUCK_AFTER_ATTEMPTS})::int AS stuck
        FROM outbox_event WHERE processed_at IS NULL`),
      this.db.execute<{ key_id: string }>(sql`
        SELECT key_id FROM signing_key WHERE status = 'active' ORDER BY active_from DESC LIMIT 1`),
      this.db.execute<{ issued_at: Date | null }>(sql`SELECT max(issued_at) AS issued_at FROM key_set`),
      this.db.execute<{ undelivered: number; gave_up: number; abandoned: number }>(sql`
        SELECT count(*) FILTER (WHERE attempts > 0)::int AS undelivered,
               count(*) FILTER (WHERE gave_up AND NOT starts_with(key, ${ABANDONED_PREFIX}))::int AS gave_up,
               count(*) FILTER (WHERE attempts > 0 AND starts_with(key, ${ABANDONED_PREFIX}))::int AS abandoned
        FROM alert_state`),
    ]);
    const c = clients.rows[0];
    const i = installs.rows[0];
    const o = outbox.rows[0];
    const a = alerts.rows[0];
    const issued = rotation.rows[0]?.issued_at ?? null;
    return {
      clients: { active: c.active, archived: c.archived },
      subscriptions: subs.rows.map((r) => ({
        productKey: r.product_key,
        trial: r.trial,
        active: r.active,
        pastDue: r.past_due,
        suspended: r.suspended,
      })),
      installations: { pending: i.pending, active: i.active, revoked: i.revoked, silent: i.silent, silentAfterMinutes },
      outbox: { pending: o.pending, stuck: o.stuck },
      keys: {
        activeKeyId: activeKey.rows[0]?.key_id ?? null,
        lastRotationAt: issued === null ? null : new Date(issued).toISOString(),
      },
      alerts: {
        channel: alertChannelFromEnv(process.env).enabled ? 'on' : 'off',
        undelivered: a.undelivered,
        gaveUp: a.gave_up,
        abandoned: a.abandoned,
      },
    };
  }

  // Daily history for the dashboard charts, rebuilt from created_at only. The schema keeps no status history,
  // so each point counts the rows that exist by the end of that UTC day AND currently have the wanted status:
  // a subscription cancelled yesterday disappears from the whole series, not just from yesterday on. That is
  // the honest limit of the data; the last point always equals what GET /dashboard reports today.
  // "Live" means trial, active or past_due (a suspended or cancelled subscription is not serving anyone).
  async trends(days: TrendDays): Promise<TrendsView> {
    // days + 1 points: the first one is the baseline (end of the day before the window).
    // Day boundaries come from the database clock, like "silent" above.
    const dayList = sql`
      SELECT d::date AS day, ((d::date + 1)::timestamp AT TIME ZONE 'UTC') AS day_end
      FROM generate_series((now() AT TIME ZONE 'UTC')::date - ${days}::int, (now() AT TIME ZONE 'UTC')::date, interval '1 day') d`;
    const [totals, perProduct] = await Promise.all([
      this.db.execute<{ clients: number; subs: number; installs: number }>(sql`
        WITH days AS (${dayList})
        SELECT (SELECT count(*) FROM client c WHERE c.status = 'active' AND c.created_at < days.day_end)::int AS clients,
               (SELECT count(*) FROM subscription s WHERE s.status IN ('trial', 'active', 'past_due') AND s.created_at < days.day_end)::int AS subs,
               (SELECT count(*) FROM installation i WHERE i.status = 'active' AND i.created_at < days.day_end)::int AS installs
        FROM days ORDER BY days.day`),
      // CROSS JOIN so a product with no subscriptions still gets a flat zero line instead of vanishing.
      this.db.execute<{ product_key: string; name: string; live: number }>(sql`
        WITH days AS (${dayList})
        SELECT p.key AS product_key, p.name AS name, count(s.id)::int AS live
        FROM product p CROSS JOIN days
        LEFT JOIN subscription s ON s.product_id = p.id
          AND s.status IN ('trial', 'active', 'past_due') AND s.created_at < days.day_end
        GROUP BY p.id, p.key, p.name, days.day
        ORDER BY p.key, days.day`),
    ]);
    const clients = totals.rows.map((r) => r.clients);
    const subs = totals.rows.map((r) => r.subs);
    const installs = totals.rows.map((r) => r.installs);

    // Rows arrive grouped by product and ordered by day; the first point of each is the baseline.
    const byKey = new Map<string, { productKey: string; name: string; live: number[] }>();
    for (const r of perProduct.rows) {
      const entry = byKey.get(r.product_key) ?? { productKey: r.product_key, name: r.name, live: [] };
      entry.live.push(r.live);
      byKey.set(r.product_key, entry);
    }
    return {
      days,
      series: {
        clientsActive: clients.slice(1),
        subscriptionsLive: subs.slice(1),
        installationsActive: installs.slice(1),
      },
      previous: { clientsActive: clients[0], subscriptionsLive: subs[0], installationsActive: installs[0] },
      byProduct: [...byKey.values()].map((p) => ({ ...p, live: p.live.slice(1) })),
    };
  }
}

// Every route must declare @RequirePermission (a unit test scans for it).
@Controller('admin/v1/dashboard')
@UseGuards(OperatorAuthGuard)
export class DashboardController {
  constructor(private readonly dashboard: DashboardService) {}

  @Get()
  @RequirePermission('client.read')
  summary() {
    return this.dashboard.summary();
  }

  // Last verified backup of the Central Admin itself ({ configured: false } until BACKUP_STATUS_FILE is set). Read-only, same permission as the summary.
  @Get('backup')
  @RequirePermission('client.read')
  backup() {
    return readBackupStatus(process.env);
  }

  // Same permission as the summary: the trends are the same figures over time.
  @Get('trends')
  @RequirePermission('client.read')
  trends(@Query() query: Record<string, unknown>) {
    return this.dashboard.trends(parseTrendDays(query.days));
  }
}

@Module({
  imports: [OperatorsModule],
  controllers: [DashboardController],
  providers: [DashboardService],
})
export class DashboardModule {}
