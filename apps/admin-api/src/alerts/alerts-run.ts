import { Inject, Injectable, Logger, Module, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { safeErrorText } from '../common/errors';
import { DB, Db, DatabaseModule } from '../db/database.module';
import { alertChannelFromEnv, createAlertChannel, parseAlertConfig } from './alert-config';
import { PgAlertStore } from './alert-store';
import type { AlertChannel } from './telegram';
import { findExpiringSubscriptions, findLoginFailures, findStaleInstallations, findStuckOutboxEvents, readWorkerAge, sweepExpiringSubscriptionAlerts, sweepJobFailureAlerts, sweepLoginFailureAlerts, sweepBackupAlert, sweepStaleLicenseAlerts, sweepStuckOutboxAlerts, sweepWorkerHeartbeatAlert, warnIfDisabled } from './alerts';
import { readBackupStatus } from './backup-status';

const logger = new Logger('Alerts');
interface AlertRunOptions {
  channel?: AlertChannel;
  tickStartedAt?: number;
}

const retryOpts = (cfg: { retryMaxMinutes: number }, tickStartedAt?: number) => ({
  retryMaxMs: cfg.retryMaxMinutes * 60_000,
  clearAbandonedBefore: tickStartedAt,
});

// Worker side: called by the worker's job table after the job transaction has committed (no lock, no open
// transaction while Telegram is called). Reads once, then sends; state lives in alert_state.
export async function runStaleLicenseAlerts(db: Db, env: NodeJS.ProcessEnv, opts: AlertRunOptions = {}): Promise<void> {
  const cfg = parseAlertConfig(env);
  const channel = opts.channel ?? createAlertChannel(cfg);
  warnIfDisabled(channel);
  if (!channel.enabled) return;
  const rows = await findStaleInstallations(db, cfg.staleLicenseHours);
  const r = await sweepStaleLicenseAlerts(rows, channel, new PgAlertStore(db), cfg, Date.now(), retryOpts(cfg, opts.tickStartedAt));
  if (r.sent + r.failed > 0) logger.log(`Stale licence alerts: ${r.sent} sent, ${r.failed} failed, ${r.gaveUp} given up`);
}

export async function runStuckOutboxAlerts(db: Db, env: NodeJS.ProcessEnv, opts: AlertRunOptions = {}): Promise<void> {
  const cfg = parseAlertConfig(env);
  const channel = opts.channel ?? createAlertChannel(cfg);
  warnIfDisabled(channel);
  if (!channel.enabled) return;
  const rows = await findStuckOutboxEvents(db, cfg.stuckOutboxAfterAttempts);
  const r = await sweepStuckOutboxAlerts(rows, channel, new PgAlertStore(db), cfg, Date.now(), retryOpts(cfg, opts.tickStartedAt));
  if (r.sent + r.failed > 0) logger.log(`Stuck outbox alerts: ${r.sent} sent, ${r.failed} failed, ${r.gaveUp} given up`);
}

export async function runExpiryAlerts(db: Db, env: NodeJS.ProcessEnv, opts: AlertRunOptions = {}): Promise<void> {
  const cfg = parseAlertConfig(env);
  const channel = opts.channel ?? createAlertChannel(cfg);
  warnIfDisabled(channel);
  if (!channel.enabled) return;
  const rows = await findExpiringSubscriptions(db, cfg.expiryDays);
  const r = await sweepExpiringSubscriptionAlerts(rows, channel, new PgAlertStore(db), Date.now(), retryOpts(cfg, opts.tickStartedAt));
  if (r.sent + r.failed > 0) logger.log(`Expiry alerts: ${r.sent} sent, ${r.failed} failed, ${r.gaveUp} given up`);
}

export async function runLoginFailureAlerts(db: Db, env: NodeJS.ProcessEnv, opts: AlertRunOptions = {}): Promise<void> {
  const cfg = parseAlertConfig(env);
  const channel = opts.channel ?? createAlertChannel(cfg);
  warnIfDisabled(channel);
  if (!channel.enabled) return;
  const found = await findLoginFailures(db, cfg.loginFailuresWindowMinutes);
  const r = await sweepLoginFailureAlerts(found, channel, new PgAlertStore(db), cfg, Date.now(), retryOpts(cfg, opts.tickStartedAt));
  if (r.sent + r.failed > 0) logger.log(`Login failure alerts: ${r.sent} sent, ${r.failed} failed, ${r.gaveUp} given up`);
}

export async function runJobFailureAlerts(db: Db, env: NodeJS.ProcessEnv, failures: ReadonlyMap<string, number>, unconfirmed: Iterable<string> = [], opts: AlertRunOptions = {}): Promise<void> {
  const cfg = parseAlertConfig(env);
  const channel = opts.channel ?? createAlertChannel(cfg);
  warnIfDisabled(channel);
  if (!channel.enabled) return;
  const r = await sweepJobFailureAlerts(failures, channel, new PgAlertStore(db), cfg, Date.now(), retryOpts(cfg, opts.tickStartedAt), unconfirmed);
  if (r.sent + r.failed > 0) logger.log(`Job failure alerts: ${r.sent} sent, ${r.failed} failed, ${r.gaveUp} given up`);
}

export async function runWorkerHeartbeatAlert(db: Db, env: NodeJS.ProcessEnv, opts: AlertRunOptions = {}): Promise<void> {
  const cfg = parseAlertConfig(env);
  const channel = createAlertChannel(cfg);
  if (!channel.enabled) return;
  const r = await sweepWorkerHeartbeatAlert(await readWorkerAge(db), channel, new PgAlertStore(db), cfg, Date.now(), retryOpts(cfg, opts.tickStartedAt));
  if (r.sent + r.failed > 0) logger.log(`Worker heartbeat alert: ${r.sent} sent, ${r.failed} failed, ${r.gaveUp} given up`);
}

// Same process as the worker alert: a file read per minute, and the API outlives the job host. Off without BACKUP_STATUS_FILE.
export async function runBackupAlert(db: Db, env: NodeJS.ProcessEnv, opts: AlertRunOptions = {}): Promise<void> {
  if (!env.BACKUP_STATUS_FILE?.trim()) return;
  const cfg = parseAlertConfig(env);
  const channel = createAlertChannel(cfg);
  if (!channel.enabled) return;
  const r = await sweepBackupAlert(await readBackupStatus(env), channel, new PgAlertStore(db), cfg, Date.now(), retryOpts(cfg, opts.tickStartedAt));
  if (r.sent + r.failed > 0) logger.log(`Backup age alert: ${r.sent} sent, ${r.failed} failed, ${r.gaveUp} given up`);
}

export const WORKER_ALERT_EVERY_MS = 60_000;

// API side: the process that outlives a dead worker. Does nothing (one log line) when the provider is noop.
@Injectable()
export class WorkerAlertRunner implements OnModuleInit, OnModuleDestroy {
  private timer: NodeJS.Timeout | undefined;
  private running = false;
  constructor(@Inject(DB) private readonly db: Db) {}

  onModuleInit(): void {
    const channel = alertChannelFromEnv(process.env);
    warnIfDisabled(channel);
    if (!channel.enabled) return;
    this.timer = setInterval(() => void this.tick(), WORKER_ALERT_EVERY_MS);
    this.timer.unref();
  }
  onModuleDestroy(): void {
    clearInterval(this.timer);
  }
  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    const opts = { tickStartedAt: Date.now() };
    try {
      await runWorkerHeartbeatAlert(this.db, process.env, opts);
    } catch (err) {
      logger.error(safeErrorText(err));
    }
    try {
      await runBackupAlert(this.db, process.env, opts);
    } catch (err) {
      logger.error(safeErrorText(err));
    } finally {
      this.running = false;
    }
  }
}

@Module({ imports: [DatabaseModule], providers: [WorkerAlertRunner] })
export class AlertsModule {}
