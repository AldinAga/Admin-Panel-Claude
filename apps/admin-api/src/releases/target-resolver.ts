import { Inject, Injectable } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { DB, Db } from '../db/database.module';
import type { InstallationRow } from '../installation-api/installation-auth.guard';
import type { ReleaseArtifact, TargetView } from './releases.service';
import { inWindow } from './window';

interface TargetRow extends Record<string, unknown> {
  protocol_version: number | null;
  version: string;
  channel: string;
  artifacts: ReleaseArtifact[];
  protocol_min: number;
  protocol_max: number;
  notes: string;
  window_start: string | null;
  window_end: string | null;
  window_tz: string;
}

// The one place that decides which release an installation is offered (D5, D17).
// The heartbeat response and GET /v1/releases/target both call it.
@Injectable()
export class TargetResolver {
  constructor(@Inject(DB) private readonly db: Db) {}

  async resolve(installation: InstallationRow): Promise<TargetView | null> {
    // Channel and protocol are read here, not from the passed row: the heartbeat
    // hands over the row as it was before its own write.
    // The installation's own target wins (D5). When it is withheld (window or
    // protocol), the channel target is NOT used instead: the operator chose
    // this installation's version on purpose.
    const { rows } = await this.db.execute<TargetRow>(sql`
      SELECT i.protocol_version, r.version, r.channel, r.artifacts, r.protocol_min, r.protocol_max, r.notes,
             t.window_start, t.window_end, t.window_tz
      FROM installation i
      JOIN subscription s ON s.id = i.subscription_id
      JOIN release_target t
        ON t.installation_id = i.id
        OR (t.installation_id IS NULL AND t.product_id = s.product_id AND t.channel = i.release_channel)
      JOIN release r ON r.id = t.release_id
      WHERE i.id = ${installation.id}
      ORDER BY (t.installation_id IS NOT NULL) DESC
      LIMIT 1`);
    const t = rows[0];
    if (!t) return null;
    if (!inWindow(new Date(), t.window_start, t.window_end, t.window_tz)) return null;
    // Narrows the accepted risk of Ruling 3: a known incompatible protocol never gets the target.
    if (t.protocol_version !== null && (t.protocol_version < t.protocol_min || t.protocol_version > t.protocol_max)) return null;
    return {
      version: t.version,
      channel: t.channel,
      artifacts: t.artifacts,
      protocolMin: t.protocol_min,
      protocolMax: t.protocol_max,
      notes: t.notes,
    };
  }
}
