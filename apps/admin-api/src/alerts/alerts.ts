import { Logger } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import type { Db } from '../db/database.module';
import { silentPredicate } from '../fleet/silent';
import { WORKER_STALE_AFTER_S } from '../worker-health';
import { LOGIN_EMAIL_LIMIT, LOGIN_EMAIL_TTL_MS, LOGIN_IP_TTL_MS } from '../operators/login-limits';
import { AlertRecord, AlertStore } from './alert-store';
import type { BackupStatus } from './backup-status';
import { AlertChannel, AlertDeliveryError } from './telegram';

const logger = new Logger('Alerts');
const HOUR = 3_600_000;
// After a failed send the next try waits this long times the number of failures (or what Telegram asked for).
export const FAILED_RETRY_MS = 10 * 60_000;
// An alert that failed this many times switches from the linear wait to a capped exponential one; it is never abandoned.
export const MAX_ATTEMPTS = 5;
// First wait after the MAX_ATTEMPTS-th failure; doubles with every further failure up to retryMaxMs.
export const GIVEUP_RETRY_MS = 15 * 60_000;
// Default for ALERT_RETRY_MAX_MINUTES.
export const RETRY_MAX_MS = 60 * 60_000;
// Sent once, after the alert that finally went through following a give-up. No ids, no names.
export const DELAYED_NOTE = 'Alarm kasni: isporučen sa zakašnjenjem.';
// Bounds a first run against a large stale fleet; the rest follow on later sweeps.
export const MAX_PER_SWEEP = 20;
// A claim ("sending now") lapses by itself if the process dies mid-send.
export const CLAIM_TTL_MS = 2 * 60_000;
// Telegram allows about one message a second to one chat.
export const SEND_PAUSE_MS = 1100;

export type SweepResult = { status: 'disabled' | 'ok'; sent: number; failed: number; gaveUp: number };
interface Opts {
  sleep?: (ms: number) => Promise<void>;
  pauseMs?: number;
  // Wall clock for the claim time (tests inject one); `now` stays the sweep's start used for sent_at and the retry times.
  tick?: () => number;
  // Longest wait between tries once an alert has failed MAX_ATTEMPTS times (ALERT_RETRY_MAX_MINUTES).
  retryMaxMs?: number;
  // Alert sweeps in one tick share the marker keys they wrote so a later success keeps them visible.
  abandonedKeys?: Set<string>;
}

// Wait after the `attempts`-th failure. Telegram's own Retry-After replaces the linear wait, but after the give-up it can only lengthen the backoff.
export function retryWaitMs(attempts: number, retryAfterMs: number | undefined, retryMaxMs = RETRY_MAX_MS): number {
  if (attempts < MAX_ATTEMPTS) return retryAfterMs ?? FAILED_RETRY_MS * attempts;
  const backoff = Math.min(GIVEUP_RETRY_MS * 2 ** Math.min(attempts - MAX_ATTEMPTS, 20), retryMaxMs);
  return Math.max(backoff, retryAfterMs ?? 0);
}

// Only ids and a reason leave the system: a client name can be a private person's name.
export const staleLicenseMessage = (installationId: string, hours: number) => `Upozorenje: instalacija ${installationId} nije javila licencu ${hours} h.`;
export const staleLicenseRecovered = (installationId: string) => `Oporavljeno: instalacija ${installationId} ponovo javlja licencu.`;
export const workerStaleMessage = (ageSeconds: number | null) =>
  ageSeconds === null
    ? 'Upozorenje: worker još nije javio signal. Fakture i istek licenci se ne obrađuju.'
    : `Upozorenje: worker ne javlja signal ${Math.floor(ageSeconds / 60)} min. Fakture i istek licenci se ne obrađuju.`;
export const workerRecovered = () => 'Oporavljeno: worker ponovo javlja signal.';

let warnedDisabled = false;
// One line per process, so a forgotten ALERT_PROVIDER does not stay silent and does not flood the log either.
export function warnIfDisabled(channel: AlertChannel): void {
  if (channel.enabled || warnedDisabled) return;
  warnedDisabled = true;
  logger.warn('ALERT_PROVIDER is noop: no alerts will be sent');
}

interface Item {
  key: string;
  text: string;
}

const retryDue = (r: AlertRecord | undefined, now: number) => !r || ((r.claimedUntil === null || r.claimedUntil < now) && (r.nextTryAt === null || r.nextTryAt <= now));

async function sweep(
  prefix: string,
  live: Item[],
  // null: nothing is announced as over (a date that passed is not a recovery); the record is just dropped.
  recoveredText: ((key: string) => string) | null,
  channel: AlertChannel,
  store: AlertStore,
  repeatHours: number,
  now: number,
  opts: Opts,
  // Keys that are still a problem but were left out of `live` (past a listing limit): never announced as recovered.
  held: string[] = [],
): Promise<SweepResult> {
  if (!channel.enabled) return { status: 'disabled', sent: 0, failed: 0, gaveUp: 0 };
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const records = new Map<string, AlertRecord>((await store.list(prefix)).map((r) => [r.key, r] as [string, AlertRecord]));
  const liveKeys = new Set([...live.map((i) => i.key), ...held]);
  const abandonedKeys = opts.abandonedKeys ?? new Set<string>();
  const res: SweepResult = { status: 'ok', sent: 0, failed: 0, gaveUp: 0 };
  let budget = MAX_PER_SWEEP;
  let first = true;
  const tick = opts.tick ?? Date.now;
  const started = tick();

  // True when the message was delivered. A failure is recorded with its next try, or given up on.
  async function send(key: string, text: string, rec: AlertRecord | undefined, recovery: boolean): Promise<boolean> {
    // The claim lasts from the moment it is taken, not from the start of the sweep: earlier sends (and a hanging Telegram) take time.
    const claimedAt = now + (tick() - started);
    const episode = recovery && rec?.sentAt != null ? { sentAt: rec.sentAt } : false;
    if (recovery && !episode) return false;
    if (!(await store.claim(key, claimedAt, CLAIM_TTL_MS, repeatHours * HOUR, episode))) return false;
    budget--;
    if (!first) await sleep(opts.pauseMs ?? SEND_PAUSE_MS);
    first = false;
    try {
      await channel.send(text);
      res.sent++;
      return true;
    } catch (err) {
      // Only the code: the error text of a transport can carry a URL.
      const code = err instanceof AlertDeliveryError ? err.code : 'unknown_error';
      const attempts = (rec?.attempts ?? 0) + 1;
      const gaveUp = attempts >= MAX_ATTEMPTS;
      const wait = retryWaitMs(attempts, err instanceof AlertDeliveryError ? err.retryAfterMs : undefined, opts.retryMaxMs);
      await store.markFailed(key, attempts, now + wait, gaveUp);
      res.failed++;
      if (attempts === MAX_ATTEMPTS) {
        res.gaveUp++;
        logger.warn(`Alert ${key.split(':')[0]} failed ${attempts} times (${code}); retrying on a slower schedule`);
      } else {
        logger.warn(`Alert ${key.split(':')[0]} not delivered: ${code}`);
      }
      return false;
    }
  }

  // One try, no state: if it fails the alert itself was still delivered, so a lost note costs nothing.
  async function sendDelayedNote(): Promise<void> {
    await sleep(opts.pauseMs ?? SEND_PAUSE_MS);
    try {
      await channel.send(DELAYED_NOTE);
    } catch (err) {
      logger.warn(`Delayed-alert note not delivered: ${err instanceof AlertDeliveryError ? err.code : 'unknown_error'}`);
    }
  }

  // Set when an alert (or its recovery) got through after a give-up; announced once at the end of the sweep.
  let delayed = false;
  for (const item of live) {
    if (budget <= 0) break;
    const rec = records.get(item.key);
    if (!retryDue(rec, now)) continue;
    if (rec?.sentAt != null && now - rec.sentAt < repeatHours * HOUR) continue;
    if (await send(item.key, item.text, rec, false)) {
      await store.markSent(item.key, now);
      if (rec?.gaveUp) delayed = true;
    }
  }

  for (const rec of records.values()) {
    if (liveKeys.has(rec.key)) continue;
    // Nobody was told about it: nothing to announce as over. A recovery that failed MAX_ATTEMPTS times keeps its row (sentAt set)
    // and is retried on the same capped backoff, still one message per alert.
    if (rec.sentAt === null) {
      const key = await store.abandon(rec, now + (tick() - started));
      if (key !== null) abandonedKeys.add(key);
      continue;
    }
    if (!recoveredText) {
      await store.remove(rec.key);
      continue;
    }
    if (budget <= 0 || !retryDue(rec, now)) continue;
    if (await send(rec.key, recoveredText(rec.key), rec, true)) {
      await store.remove(rec.key);
      if (rec.gaveUp) delayed = true;
    }
  }
  // One note per sweep however many alerts were delayed; at most MAX_PER_SWEEP alert sends plus this one.
  if (delayed) await sendDelayedNote();
  if (res.sent > 0) await store.clearAbandoned(abandonedKeys);
  return res;
}

type StaleRow = { id: string; stale_hours: number };

// The same "no signal" definition as the fleet's silent mark (fleet/silent.ts) with a longer limit:
// last heartbeat, else first licence, else creation. One statement, no transaction held afterwards.
export async function findStaleInstallations(db: Db, staleHours: number): Promise<StaleRow[]> {
  const { rows } = await db.execute<StaleRow>(sql`
    SELECT i.id,
      floor(extract(epoch FROM now() - coalesce(i.last_heartbeat_at,
        (SELECT min(l.issued_at) FROM license l WHERE l.installation_id = i.id), i.created_at)) / 3600)::int AS stale_hours
    FROM installation i
    WHERE ${silentPredicate(sql`i`, staleHours * 60)}
    ORDER BY i.id`);
  return rows;
}

export function sweepStaleLicenseAlerts(
  rows: StaleRow[],
  channel: AlertChannel,
  store: AlertStore,
  cfg: { repeatHours: number },
  now = Date.now(),
  opts: Opts = {},
): Promise<SweepResult> {
  return sweep('stale:', rows.map((r) => ({ key: `stale:${r.id}`, text: staleLicenseMessage(r.id, r.stale_hours) })), (k) => staleLicenseRecovered(k.slice('stale:'.length)), channel, store, cfg.repeatHours, now, opts);
}

// Only the event id, kind and attempt count leave the system: last_error can quote data, and no client name is read at all.
export const stuckOutboxMessage = (eventId: string, kind: string, attempts: number) =>
  `Upozorenje: outbox događaj ${eventId} (${kind}) ne uspeva ${attempts} puta. Worker ga i dalje pokušava, ali licenca se možda ne obnavlja.`;
export const stuckOutboxRecovered = (eventId: string) => `Oporavljeno: outbox događaj ${eventId} je obrađen.`;

type StuckRow = { id: string; kind: string; attempts: number };

// At most this many stuck events get an alert of their own (below MAX_PER_SWEEP, so the summary always fits).
export const MAX_STUCK_LISTED = 10;
export const OUTBOX_OVERFLOW_KEY = 'outbox:overflow';
export const stuckOutboxOverflowMessage = (more: number) => `Upozorenje: još ${more} zapelih outbox događaja (pojedinačno se javlja ${MAX_STUCK_LISTED} najstarijih).`;
const stuckOutboxOverflowRecovered = () => 'Oporavljeno: nema više viška zapelih outbox događaja.';

export interface StuckFound {
  // The oldest (by seq) up to MAX_STUCK_LISTED.
  rows: StuckRow[];
  total: number;
  // Ids of the stuck events past the limit: still stuck, so never "recovered".
  beyond: string[];
}

// Unprocessed events that failed at least `minAttempts` times. Read only: the worker never gives up on them (R17).
export async function findStuckOutboxEvents(db: Db, minAttempts: number): Promise<StuckFound> {
  const { rows } = await db.execute<StuckRow>(sql`
    SELECT id, kind, attempts FROM outbox_event
    WHERE processed_at IS NULL AND attempts >= ${minAttempts}
    ORDER BY seq
    LIMIT ${MAX_STUCK_LISTED + 1}`);
  if (rows.length <= MAX_STUCK_LISTED) return { rows, total: rows.length, beyond: [] };
  // Only ids and a count for the rest: enough to keep them from looking recovered and to say how many.
  const rest = await db.execute<{ id: string }>(sql`
    SELECT id FROM outbox_event
    WHERE processed_at IS NULL AND attempts >= ${minAttempts}
    ORDER BY seq
    OFFSET ${MAX_STUCK_LISTED}`);
  return { rows: rows.slice(0, MAX_STUCK_LISTED), total: MAX_STUCK_LISTED + rest.rows.length, beyond: rest.rows.map((r) => r.id) };
}

export function sweepStuckOutboxAlerts(
  found: StuckFound,
  channel: AlertChannel,
  store: AlertStore,
  cfg: { repeatHours: number },
  now = Date.now(),
  opts: Opts = {},
): Promise<SweepResult> {
  const live = found.rows.map((r) => ({ key: `outbox:${r.id}`, text: stuckOutboxMessage(r.id, r.kind, r.attempts) }));
  if (found.beyond.length > 0) live.push({ key: OUTBOX_OVERFLOW_KEY, text: stuckOutboxOverflowMessage(found.total - found.rows.length) });
  const recovered = (k: string) => (k === OUTBOX_OVERFLOW_KEY ? stuckOutboxOverflowRecovered() : stuckOutboxRecovered(k.slice('outbox:'.length)));
  return sweep('outbox:', live, recovered, channel, store, cfg.repeatHours, now, opts, found.beyond.map((id) => `outbox:${id}`));
}

// Only ids, the catalogue product name and the date leave the system: a client name can be a private person's name.
export const subscriptionExpiringMessage = (subscriptionId: string, product: string, endDate: string, daysLeft: number) =>
  `Upozorenje: pretplata ${subscriptionId} (${product}) ističe ${endDate}, za ${daysLeft} d. Ako nije plaćena, licenca staje posle toga.`;
// One message per subscription and period: a later period has a new key, and a lapsed period is not a "recovery".
export const EXPIRY_REPEAT_HOURS = 24 * 365;

type ExpiringRow = { id: string; product_name: string; end_date: string; end_epoch: string; days_left: number };

// Trial or active subscriptions whose period ends within `days` days and has not ended yet (what the expiry sweep
// has not yet moved to past_due). Same cancel_at rule as the sweep: a cancellation already due is not "expiring".
export async function findExpiringSubscriptions(db: Db, days: number): Promise<ExpiringRow[]> {
  const { rows } = await db.execute<ExpiringRow>(sql`
    SELECT s.id, p.name AS product_name,
      to_char(s.current_period_end AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS end_date,
      floor(extract(epoch FROM s.current_period_end))::bigint::text AS end_epoch,
      ceil(extract(epoch FROM s.current_period_end - now()) / 86400)::int AS days_left
    FROM subscription s JOIN product p ON p.id = s.product_id
    WHERE s.status IN ('trial', 'active')
      AND s.current_period_end > now()
      AND s.current_period_end <= now() + ${days} * interval '1 day'
      AND (s.cancel_at IS NULL OR s.cancel_at > now())
    ORDER BY s.current_period_end, s.id`);
  return rows;
}

export function sweepExpiringSubscriptionAlerts(
  rows: ExpiringRow[],
  channel: AlertChannel,
  store: AlertStore,
  now = Date.now(),
  opts: Opts = {},
): Promise<SweepResult> {
  const live = rows.map((r) => ({ key: `expiry:${r.id}:${r.end_epoch}`, text: subscriptionExpiringMessage(r.id, r.product_name, r.end_date, r.days_left) }));
  return sweep('expiry:', live, null, channel, store, EXPIRY_REPEAT_HOURS, now, opts);
}

// Only counts leave the system: no operator email or name, no address. The audit rows hold the detail for whoever opens the audit log.
export const LOGIN_FAILURES_KEY = 'login:failures';
export const loginFailuresMessage = (failures: number, windowMinutes: number, addresses: number) =>
  `Upozorenje: ${failures} neuspelih prijava operatera u poslednjih ${windowMinutes} min, sa ${addresses} razl. adresa. Detalji su u dnevniku revizije (operator.login_failed).`;
export const loginFailuresRecovered = () => 'Oporavljeno: neuspele prijave operatera su ponovo ispod praga.';

// A type alias, not an interface: db.execute<T> needs an index signature.
export type LoginFailures = { failures: number; throttled: number; addresses: number };

// Longest block a login throttle can hold (the per-account one); the fallback for a throttled row without after.windowSeconds.
export const THROTTLE_BLOCK_SECONDS = Math.ceil(Math.max(LOGIN_EMAIL_TTL_MS, LOGIN_IP_TTL_MS) / 1000);
// Added to a row's own block length for clock and write delay.
const THROTTLE_RESERVE_SECONDS = 30;

// Refused logins recorded by the audit trail in the last `windowMinutes`. `throttled` counts the operator.login_throttled
// rows (one per throttle window): they are not failures, but they prove the attack is still going on while the throttle
// answers 429 and no new operator.login_failed row is written. The row carries after.windowSeconds, the length of its
// block (60 s per address, 15 min per account), and counts for max(window, that + reserve), otherwise a short window lets
// the one row age out while the block goes on; a row never counts longer than its block, so it cannot hold the alert forever.
export async function findLoginFailures(db: Db, windowMinutes: number): Promise<LoginFailures> {
  const windowSeconds = windowMinutes * 60;
  const lookback = sql`greatest(${windowSeconds}::int, coalesce((after->>'windowSeconds')::int, ${THROTTLE_BLOCK_SECONDS}::int) + ${THROTTLE_RESERVE_SECONDS}::int)`;
  const { rows } = await db.execute<LoginFailures>(sql`
    SELECT count(*) FILTER (WHERE action = 'operator.login_failed' AND created_at > now() - ${windowSeconds}::int * interval '1 second')::int AS failures,
      count(*) FILTER (WHERE action = 'operator.login_throttled' AND created_at > now() - ${lookback} * interval '1 second')::int AS throttled,
      count(DISTINCT ip) FILTER (WHERE action = 'operator.login_failed' AND created_at > now() - ${windowSeconds}::int * interval '1 second')::int AS addresses
    FROM audit_event
    WHERE action IN ('operator.login_failed', 'operator.login_throttled')
      AND created_at > now() - (${windowSeconds}::int + ${THROTTLE_BLOCK_SECONDS}::int + ${THROTTLE_RESERVE_SECONDS}::int) * interval '1 second'`);
  return rows[0] ?? { failures: 0, throttled: 0, addresses: 0 };
}

// The per-account throttle blocks at LOGIN_EMAIL_LIMIT, so more than that many failures against one account can never be
// recorded: a configured threshold above it is lowered to it, otherwise an attack on one account would never alert.
export const effectiveLoginThreshold = (configured: number) => Math.min(configured, LOGIN_EMAIL_LIMIT);

export function sweepLoginFailureAlerts(
  found: LoginFailures,
  channel: AlertChannel,
  store: AlertStore,
  cfg: { repeatHours: number; loginFailuresThreshold: number; loginFailuresWindowMinutes: number },
  now = Date.now(),
  opts: Opts = {},
): Promise<SweepResult> {
  const threshold = effectiveLoginThreshold(cfg.loginFailuresThreshold);
  const isLive = found.failures >= threshold;
  const live = isLive ? [{ key: LOGIN_FAILURES_KEY, text: loginFailuresMessage(found.failures, cfg.loginFailuresWindowMinutes, found.addresses) }] : [];
  // Hysteresis: between the lower mark and the threshold, or while a throttle row is still in the window, the episode is
  // not over. It stays "held" (no repeat, no recovery), so a count around the threshold gives one alert, not alert/recovery pairs.
  const held = !isLive && (found.throttled > 0 || found.failures >= Math.ceil(threshold / 2)) ? [LOGIN_FAILURES_KEY] : [];
  return sweep('login:', live, loginFailuresRecovered, channel, store, cfg.repeatHours, now, opts, held);
}

// Age of the worker's last beat in seconds from the database clock; null when it never beat.
export async function readWorkerAge(db: Db): Promise<number | null> {
  const { rows } = await db.execute<{ age: number | null }>(sql`SELECT floor(extract(epoch FROM now() - max(beat_at)))::int AS age FROM worker_heartbeat`);
  return rows[0]?.age ?? null;
}

// Must run in a process that outlives the worker (the API): a dead worker cannot report itself.
// Same rule as GET /health/worker: older than three missed beats, or never beaten.
export function sweepWorkerHeartbeatAlert(
  age: number | null,
  channel: AlertChannel,
  store: AlertStore,
  cfg: { repeatHours: number },
  now = Date.now(),
  opts: Opts = {},
): Promise<SweepResult> {
  const stale = age === null || age > WORKER_STALE_AFTER_S;
  return sweep('worker:', stale ? [{ key: 'worker:heartbeat', text: workerStaleMessage(age) }] : [], workerRecovered, channel, store, cfg.repeatHours, now, opts);
}

// A worker job that failed this many runs in a row (the worker itself is alive, so the heartbeat alert stays silent).
export const JOB_FAILURE_THRESHOLD = 3;
// Only the job name (a constant in jobs.ts) and the count leave the system; the error text stays in the worker log.
export const jobFailedMessage = (name: string, failures: number) =>
  `Upozorenje: posao ${name} u workeru ne uspeva ${failures} puta zaredom. Worker radi, ali taj posao ne obavlja svoj deo; greska je u logu workera.`;
export const jobRecovered = (key: string) => `Oporavljeno: posao ${key.slice('job:'.length)} u workeru ponovo uspeva.`;

// One alert per failing job (key job:<name>); "Oporavljeno" once its streak is cleared.
// `unconfirmed`: jobs that have not succeeded since this worker started. The counter is in memory, so after a restart an
// empty streak proves nothing: those jobs are held (no recovery, no removal) until they really succeed once.
export function sweepJobFailureAlerts(
  failures: ReadonlyMap<string, number>,
  channel: AlertChannel,
  store: AlertStore,
  cfg: { repeatHours: number },
  now = Date.now(),
  opts: Opts = {},
  unconfirmed: Iterable<string> = [],
): Promise<SweepResult> {
  const live = [...failures].filter(([, n]) => n >= JOB_FAILURE_THRESHOLD).map(([name, n]) => ({ key: `job:${name}`, text: jobFailedMessage(name, n) }));
  const held = [...unconfirmed].map((name) => `job:${name}`);
  return sweep('job:', live, jobRecovered, channel, store, cfg.repeatHours, now, opts, held);
}

export const BACKUP_ALERT_KEY = 'backup:age';
export const backupStaleMessage = (s: Pick<BackupStatus, 'ageHours' | 'staleAfterHours'>) =>
  s.ageHours === null
    ? 'Upozorenje: nema podatka o poslednjem uspešnom backupu Centralnog admina.'
    : `Upozorenje: poslednji uspešan backup Centralnog admina je star ${Math.floor(s.ageHours)} h (granica ${s.staleAfterHours} h).`;
export const backupRecovered = () => 'Oporavljeno: backup Centralnog admina je ponovo svež.';

// One alert while the last verified backup of the Central Admin is older than the limit (or its status file is missing);
// "Oporavljeno" once a newer one shows. Does nothing when BACKUP_STATUS_FILE is not set (status.configured is false).
export function sweepBackupAlert(
  status: BackupStatus,
  channel: AlertChannel,
  store: AlertStore,
  cfg: { repeatHours: number },
  now = Date.now(),
  opts: Opts = {},
): Promise<SweepResult> {
  const live = status.configured && status.stale ? [{ key: BACKUP_ALERT_KEY, text: backupStaleMessage(status) }] : [];
  return sweep('backup:', live, backupRecovered, channel, store, cfg.repeatHours, now, opts);
}
