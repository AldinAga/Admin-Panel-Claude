import { sql } from 'drizzle-orm';
import { AuditService } from '../../../admin-api/src/audit/audit.service';
import { parseSilentAfterMinutes } from '../../../admin-api/src/config';
import type { Tx } from '../../../admin-api/src/db/database.module';
import { AlertNotifier, NoopAlertNotifier } from '../../../admin-api/src/fleet/alert-notifier';
import { silentPredicate } from '../../../admin-api/src/fleet/silent';

const audit = new AuditService();

type Kind = 'silent' | 'recovered';
type Marked = {
  id: string;
  last_heartbeat_at: Date | null;
  silent_since: Date | null;
};

// Writes the event, its audit row and the notification result. A notifier
// failure is recorded on the row and never aborts the sweep.
async function emit(tx: Tx, notifier: AlertNotifier, kind: Kind, rows: Marked[], before: (r: Marked) => unknown, after: (r: Marked) => unknown) {
  for (const r of rows) {
    const { rows: ev } = await tx.execute<{ id: string }>(
      sql`INSERT INTO silent_event (installation_id, kind, last_heartbeat_at) VALUES (${r.id}, ${kind}, ${r.last_heartbeat_at}) RETURNING id`,
    );
    await audit.record(tx, {
      actorType: 'system',
      actorId: null,
      action: kind === 'silent' ? 'installation.silent' : 'installation.recovered',
      entityType: 'installation',
      entityId: r.id,
      before: { silentSince: before(r) },
      after: { silentSince: after(r) },
    });
    try {
      await notifier.notify({ installationId: r.id, kind });
    } catch (err) {
      await tx.execute(sql`UPDATE silent_event SET notify_error = ${(err instanceof Error ? err.message : String(err)).slice(0, 200)} WHERE id = ${ev[0].id}`);
    }
  }
}

// Marks installations silent and recovered (D1). Each transition is a
// conditional UPDATE that returns the rows it won, so two concurrent sweeps
// cannot both emit the event: the loser re-checks the row after the winner
// commits and finds nothing to change.
export async function sweepSilentInstallations(
  tx: Tx,
  env: NodeJS.ProcessEnv,
  notifier: AlertNotifier = new NoopAlertNotifier(),
): Promise<number> {
  const minutes = parseSilentAfterMinutes(env);

  const marked = await tx.execute<Marked>(sql`
    UPDATE installation i SET silent_since = now()
    WHERE i.silent_since IS NULL AND ${silentPredicate(sql`i`, minutes)}
    RETURNING i.id, i.last_heartbeat_at, i.silent_since`);
  await emit(tx, notifier, 'silent', marked.rows, () => null, (r) => r.silent_since);

  // Recovered: a heartbeat arrived after the installation was marked silent.
  const recovered = await tx.execute<Marked>(sql`
    UPDATE installation i SET silent_since = NULL
    FROM (SELECT id, silent_since FROM installation
          WHERE silent_since IS NOT NULL AND status = 'active' AND last_heartbeat_at > silent_since
          FOR UPDATE) old
    WHERE i.id = old.id AND i.silent_since IS NOT NULL
    RETURNING i.id, i.last_heartbeat_at, old.silent_since`);
  await emit(tx, notifier, 'recovered', recovered.rows, (r) => r.silent_since, () => null);

  // A revoked installation is no longer expected to call: clear without noise.
  const cleared = await tx.execute(sql`UPDATE installation SET silent_since = NULL WHERE silent_since IS NOT NULL AND status <> 'active'`);

  return marked.rows.length + recovered.rows.length + (cleared.rowCount ?? 0);
}
