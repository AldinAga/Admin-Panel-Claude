import { Controller, Get, Inject, Injectable, Module, UseGuards } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { DB, Db } from '../db/database.module';
import { OperatorAuthGuard } from '../operators/operator-auth.guard';
import { OperatorsModule } from '../operators/operators.module';
import { RequirePermission } from '../operators/permissions';
import { STUCK_AFTER_ATTEMPTS } from '../outbox/stuck';

export interface DashboardView {
  clients: { active: number; archived: number };
  subscriptions: Array<{ productKey: string; trial: number; active: number; pastDue: number; suspended: number }>;
  installations: { pending: number; active: number; revoked: number; silentOver24h: number };
  // `pending` is every unprocessed event; `stuck` is the subset that has failed
  // STUCK_AFTER_ATTEMPTS times or more.
  outbox: { pending: number; stuck: number };
  keys: { activeKeyId: string | null; lastRotationAt: string | null };
}

// One aggregate query per area (no per-row lookups), so the cost does not grow
// with the number of clients or subscriptions. Read-only: nothing is written or
// audited.
@Injectable()
export class DashboardService {
  constructor(@Inject(DB) private readonly db: Db) {}

  async summary(): Promise<DashboardView> {
    const [clients, subs, installs, outbox, activeKey, rotation] = await Promise.all([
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
      // "Silent" uses the database clock, the same one that stamps heartbeats, so
      // an app server with a skewed clock cannot misreport it.
      this.db.execute<{ pending: number; active: number; revoked: number; silent: number }>(sql`
        SELECT count(*) FILTER (WHERE status = 'pending')::int AS pending,
               count(*) FILTER (WHERE status = 'active')::int AS active,
               count(*) FILTER (WHERE status = 'revoked')::int AS revoked,
               count(*) FILTER (WHERE status = 'active'
                 AND (last_heartbeat_at IS NULL OR last_heartbeat_at < now() - interval '24 hours'))::int AS silent
        FROM installation`),
      this.db.execute<{ pending: number; stuck: number }>(sql`
        SELECT count(*)::int AS pending,
               count(*) FILTER (WHERE attempts >= ${STUCK_AFTER_ATTEMPTS})::int AS stuck
        FROM outbox_event WHERE processed_at IS NULL`),
      this.db.execute<{ key_id: string }>(sql`
        SELECT key_id FROM signing_key WHERE status = 'active' ORDER BY active_from DESC LIMIT 1`),
      this.db.execute<{ issued_at: Date | null }>(sql`SELECT max(issued_at) AS issued_at FROM key_set`),
    ]);
    const c = clients.rows[0];
    const i = installs.rows[0];
    const o = outbox.rows[0];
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
      installations: { pending: i.pending, active: i.active, revoked: i.revoked, silentOver24h: i.silent },
      outbox: { pending: o.pending, stuck: o.stuck },
      keys: {
        activeKeyId: activeKey.rows[0]?.key_id ?? null,
        lastRotationAt: issued === null ? null : new Date(issued).toISOString(),
      },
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
}

@Module({
  imports: [OperatorsModule],
  controllers: [DashboardController],
  providers: [DashboardService],
})
export class DashboardModule {}
