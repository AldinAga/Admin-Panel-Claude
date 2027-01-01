import { sql } from 'drizzle-orm';
import type { Db } from '../db/database.module';

// What is known about one alert key. Times are epoch milliseconds of the process that wrote them.
export interface AlertRecord {
  key: string;
  // Last time the problem message was delivered; null if it never was.
  sentAt: number | null;
  attempts: number;
  nextTryAt: number | null;
  // Failed MAX_ATTEMPTS times or more; still retried, on a capped backoff. Marks the next delivery as delayed.
  gaveUp: boolean;
  // Another sweep is sending this one right now (until this time).
  claimedUntil: number | null;
}

export interface AlertStore {
  list(prefix: string): Promise<AlertRecord[]>;
  // Atomic, and decided on the stored state at the moment of the call, not on what the caller read earlier: true for exactly
  // one caller while the alert is still due (not sent within repeatMs, not waiting for a retry, not claimed).
  // A problem claim creates the record if missing. A recovery claim only takes an existing record whose stored sent_at equals
  // the one the caller read ({ sentAt }), so "Oporavljeno" is never announced for a newer episode of the same key.
  claim(key: string, now: number, ttlMs: number, repeatMs: number, recovery: false | { sentAt: number }): Promise<boolean>;
  markSent(key: string, now: number): Promise<void>;
  markFailed(key: string, attempts: number, nextTryAt: number, gaveUp: boolean): Promise<void>;
  remove(key: string): Promise<void>;
  // For a resolved problem that was never delivered, keep failed attempts under ABANDONED_PREFIX for health reporting.
  // Drop unattempted rows and leave delivered rows, active claims and newer retry schedules alone.
  abandon(snapshot: AlertRecord, now: number): Promise<void>;
  clearAbandoned(before?: number): Promise<void>;
}

export const ABANDONED_PREFIX = 'undelivered:';

export class MemoryAlertStore implements AlertStore {
  readonly rows = new Map<string, AlertRecord & { abandonedAt?: number }>();
  async list(prefix: string) {
    return [...this.rows.values()].filter((r) => r.key.startsWith(prefix)).map((r) => ({ ...r }));
  }
  async claim(key: string, now: number, ttlMs: number, repeatMs: number, recovery: false | { sentAt: number }) {
    const old = this.rows.get(key);
    if (recovery && (!old || old.sentAt !== recovery.sentAt)) return false;
    const r = old ?? { key, sentAt: null, attempts: 0, nextTryAt: null, gaveUp: false, claimedUntil: null };
    // gaveUp does not block: the backoff in nextTryAt paces the retries after the give-up.
    if (r.nextTryAt !== null && r.nextTryAt > now) return false;
    if (!recovery && r.sentAt !== null && r.sentAt + repeatMs > now) return false;
    if (r.claimedUntil !== null && r.claimedUntil >= now) return false;
    this.rows.set(key, { ...r, claimedUntil: now + ttlMs });
    return true;
  }
  async markSent(key: string, now: number) {
    const r = this.rows.get(key);
    if (r) this.rows.set(key, { ...r, sentAt: now, attempts: 0, nextTryAt: null, gaveUp: false, claimedUntil: null });
  }
  async markFailed(key: string, attempts: number, nextTryAt: number, gaveUp: boolean) {
    const r = this.rows.get(key);
    if (r) this.rows.set(key, { ...r, attempts, nextTryAt, gaveUp, claimedUntil: null });
  }
  async remove(key: string) {
    this.rows.delete(key);
  }
  async abandon({ key, attempts, nextTryAt }: AlertRecord, now: number) {
    const r = this.rows.get(key);
    if (!r || r.sentAt !== null || (r.claimedUntil !== null && r.claimedUntil >= now) || r.attempts !== attempts || r.nextTryAt !== nextTryAt) return;
    this.rows.delete(key);
    if (r.attempts > 0) {
      const abandonedKey = ABANDONED_PREFIX + key;
      this.rows.set(abandonedKey, { ...r, key: abandonedKey, nextTryAt: null, claimedUntil: null, abandonedAt: now });
    }
  }
  async clearAbandoned(before?: number) {
    for (const [key, row] of this.rows) {
      if (key.startsWith(ABANDONED_PREFIX) && (before === undefined || row.abandonedAt === undefined || row.abandonedAt < before)) this.rows.delete(key);
    }
  }
}

type Row = { key: string; sent_at_ms: string | null; attempts: number; next_try_at_ms: string | null; gave_up: boolean; claimed_until_ms: string | null };
const num = (v: string | null) => (v === null ? null : Number(v));

// Table alert_state (migration 0021). Every call is its own statement, so no transaction stays open while a message is sent.
export class PgAlertStore implements AlertStore {
  constructor(private readonly db: Pick<Db, 'execute'>) {}

  async list(prefix: string) {
    const { rows } = await this.db.execute<Row>(
      sql`SELECT key, sent_at_ms, attempts, next_try_at_ms, gave_up, claimed_until_ms FROM alert_state WHERE starts_with(key, ${prefix}) ORDER BY key`,
    );
    return rows.map((r) => ({ key: r.key, sentAt: num(r.sent_at_ms), attempts: r.attempts, nextTryAt: num(r.next_try_at_ms), gaveUp: r.gave_up, claimedUntil: num(r.claimed_until_ms) }));
  }
  async claim(key: string, now: number, ttlMs: number, repeatMs: number, recovery: false | { sentAt: number }) {
    // The conditions are in the statement so a sweep that read the state earlier cannot send what another already sent.
    // gave_up does not block: the backoff in next_try_at_ms paces the retries after the give-up.
    const due = sql`(alert_state.next_try_at_ms IS NULL OR alert_state.next_try_at_ms <= ${now})
      AND (alert_state.claimed_until_ms IS NULL OR alert_state.claimed_until_ms < ${now})`;
    const res = recovery
      ? await this.db.execute(sql`UPDATE alert_state SET claimed_until_ms = ${now + ttlMs}
          WHERE key = ${key} AND sent_at_ms = ${recovery.sentAt} AND ${due} RETURNING key`)
      : await this.db.execute(sql`
          INSERT INTO alert_state (key, claimed_until_ms) VALUES (${key}, ${now + ttlMs})
          ON CONFLICT (key) DO UPDATE SET claimed_until_ms = EXCLUDED.claimed_until_ms
          WHERE (alert_state.sent_at_ms IS NULL OR alert_state.sent_at_ms + ${repeatMs} <= ${now}) AND ${due}
          RETURNING key`);
    return res.rows.length === 1;
  }

  async markSent(key: string, now: number) {
    await this.db.execute(sql`UPDATE alert_state SET sent_at_ms = ${now}, attempts = 0, next_try_at_ms = NULL, gave_up = false, claimed_until_ms = NULL WHERE key = ${key}`);
  }
  async markFailed(key: string, attempts: number, nextTryAt: number, gaveUp: boolean) {
    await this.db.execute(sql`UPDATE alert_state SET attempts = ${attempts}, next_try_at_ms = ${nextTryAt}, gave_up = ${gaveUp}, claimed_until_ms = NULL WHERE key = ${key}`);
  }
  async remove(key: string) {
    await this.db.execute(sql`DELETE FROM alert_state WHERE key = ${key}`);
  }
  async abandon({ key, attempts, nextTryAt }: AlertRecord, now: number) {
    // Check the current row in the same statement so a stale sweep cannot remove another sender's work.
    await this.db.execute(sql`
      WITH moved AS (
        DELETE FROM alert_state
        WHERE key = ${key} AND sent_at_ms IS NULL
          AND (claimed_until_ms IS NULL OR claimed_until_ms < ${now})
          AND attempts = ${attempts} AND next_try_at_ms IS NOT DISTINCT FROM ${nextTryAt}
        RETURNING attempts, gave_up
      )
      INSERT INTO alert_state (key, attempts, gave_up, abandoned_at_ms)
      SELECT ${ABANDONED_PREFIX + key}, attempts, gave_up, ${now}::bigint FROM moved WHERE attempts > 0
      ON CONFLICT (key) DO UPDATE SET attempts = EXCLUDED.attempts, gave_up = EXCLUDED.gave_up, abandoned_at_ms = EXCLUDED.abandoned_at_ms`);
  }
  async clearAbandoned(before?: number) {
    // Rows from before the timestamp was introduced can be cleared by any successful delivery.
    const cutoff = before === undefined ? sql`` : sql`AND (abandoned_at_ms IS NULL OR abandoned_at_ms < ${before})`;
    await this.db.execute(sql`DELETE FROM alert_state WHERE starts_with(key, ${ABANDONED_PREFIX}) ${cutoff}`);
  }
}
