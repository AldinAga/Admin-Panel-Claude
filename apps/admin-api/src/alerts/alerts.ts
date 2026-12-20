import { Logger } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import type { Tx } from '../db/database.module';
import { silentPredicate } from '../fleet/silent';
import { WORKER_STALE_AFTER_S } from '../health.controller';
import { AlertChannel, AlertDeliveryError } from './telegram';

const logger = new Logger('Alerts');
const HOUR = 3_600_000;
// A failed send is tried again after this long, not on every sweep.
export const FAILED_RETRY_MS = 10 * 60_000;
// Bounds a first run against a large stale fleet; the rest follow on later sweeps.
export const MAX_PER_SWEEP = 20;

// Remembers when each alert key was last sent or failed. In memory: a worker restart can repeat an alert once.
export class AlertState {
  private readonly sent = new Map<string, number>();
  private readonly failed = new Map<string, number>();

  due(key: string, now: number, repeatMs: number): boolean {
    const s = this.sent.get(key);
    const f = this.failed.get(key);
    return (s === undefined || now - s >= repeatMs) && (f === undefined || now - f >= FAILED_RETRY_MS);
  }
  markSent(key: string, now: number): void {
    this.sent.set(key, now);
    this.failed.delete(key);
  }
  markFailed(key: string, now: number): void {
    this.failed.set(key, now);
  }
  // Forgets keys of one kind that are no longer in trouble, so a new episode alerts at once.
  retain(prefix: string, live: Set<string>): void {
    for (const m of [this.sent, this.failed]) for (const k of [...m.keys()]) if (k.startsWith(prefix) && !live.has(k)) m.delete(k);
  }
}

const clip = (s: string) => (s.length > 80 ? `${s.slice(0, 79)}…` : s);

export function staleLicenseMessage(client: string, installation: string, hours: number): string {
  return `Upozorenje: instalacija „${clip(installation)}“ (klijent ${clip(client)}) nije javila licencu ${hours} h. Proverite vezu i uređaj.`;
}

export function workerStaleMessage(ageSeconds: number | null): string {
  return ageSeconds === null
    ? 'Upozorenje: worker još nije javio signal. Fakture i istek licenci se ne obrađuju.'
    : `Upozorenje: worker ne javlja signal ${Math.floor(ageSeconds / 60)} min. Fakture i istek licenci se ne obrađuju.`;
}

async function deliver(channel: AlertChannel, state: AlertState, key: string, text: string, now: number): Promise<boolean> {
  try {
    await channel.send(text);
    state.markSent(key, now);
    return true;
  } catch (err) {
    state.markFailed(key, now);
    // Only the code: the error text of a transport can carry a URL.
    logger.warn(`Alert ${key.split(':')[0]} not delivered: ${err instanceof AlertDeliveryError ? err.code : 'unknown_error'}`);
    return false;
  }
}

interface StaleRow {
  id: string;
  name: string;
  client_name: string;
  stale_hours: number;
}

// The same "no signal" definition as the fleet's silent mark (fleet/silent.ts) with a longer limit:
// last heartbeat, else first licence, else creation.
export async function findStaleInstallations(tx: Tx, staleHours: number): Promise<StaleRow[]> {
  const { rows } = await tx.execute<StaleRow>(sql`
    SELECT i.id, i.name, c.name AS client_name,
      floor(extract(epoch FROM now() - coalesce(i.last_heartbeat_at,
        (SELECT min(l.issued_at) FROM license l WHERE l.installation_id = i.id), i.created_at)) / 3600)::int AS stale_hours
    FROM installation i
    JOIN subscription s ON s.id = i.subscription_id
    JOIN client c ON c.id = s.client_id
    WHERE ${silentPredicate(sql`i`, staleHours * 60)}
    ORDER BY i.id`);
  return rows;
}

export async function sweepStaleLicenseAlerts(
  tx: Tx,
  channel: AlertChannel,
  state: AlertState,
  cfg: { staleLicenseHours: number; repeatHours: number },
  now = Date.now(),
): Promise<{ sent: number; failed: number }> {
  if (!channel.enabled) return { sent: 0, failed: 0 };
  const rows = await findStaleInstallations(tx, cfg.staleLicenseHours);
  state.retain('stale:', new Set(rows.map((r) => `stale:${r.id}`)));
  let sent = 0;
  let failed = 0;
  for (const r of rows) {
    if (sent + failed >= MAX_PER_SWEEP) break;
    const key = `stale:${r.id}`;
    if (!state.due(key, now, cfg.repeatHours * HOUR)) continue;
    if (await deliver(channel, state, key, staleLicenseMessage(r.client_name, r.name, r.stale_hours), now)) sent++;
    else failed++;
  }
  return { sent, failed };
}

// Must run in a process that outlives the worker (the API): a dead worker cannot report itself.
// Same rule as GET /health/worker: older than three missed beats, or never beaten.
export async function sweepWorkerHeartbeatAlert(
  tx: Tx,
  channel: AlertChannel,
  state: AlertState,
  cfg: { repeatHours: number },
  now = Date.now(),
): Promise<{ sent: number; failed: number }> {
  if (!channel.enabled) return { sent: 0, failed: 0 };
  const { rows } = await tx.execute<{ age: number | null }>(sql`SELECT floor(extract(epoch FROM now() - max(beat_at)))::int AS age FROM worker_heartbeat`);
  const age = rows[0]?.age ?? null;
  const stale = age === null || age > WORKER_STALE_AFTER_S;
  state.retain('worker:', new Set(stale ? ['worker:heartbeat'] : []));
  if (!stale || !state.due('worker:heartbeat', now, cfg.repeatHours * HOUR)) return { sent: 0, failed: 0 };
  return (await deliver(channel, state, 'worker:heartbeat', workerStaleMessage(age), now)) ? { sent: 1, failed: 0 } : { sent: 0, failed: 1 };
}
