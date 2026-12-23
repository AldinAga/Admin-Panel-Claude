// admin-worker imports admin-api by relative path (../../admin-api/src) instead of
// through a package or a copy: the issuing, signing and database code then has
// exactly one source, tests need no build step, and tsc (rootDir ..) emits both
// trees under dist/. The cost is that the worker depends on admin-api's own
// dependencies, which is why its package.json repeats them.
import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { drizzle } from 'drizzle-orm/node-postgres';
import { AuditService } from '../../admin-api/src/audit/audit.service';
import { safeErrorText } from '../../admin-api/src/common/errors';
import { logLevels } from '../../admin-api/src/common/log-levels';
import { loadConfig } from '../../admin-api/src/config';
import { createPool } from '../../admin-api/src/db/pool';
import * as schema from '../../admin-api/src/db/schema';
import { assertProductionConfig } from '../../admin-api/src/production-gate';
import { KeyStore } from '../../admin-api/src/keys/key-store';
import { KeysService } from '../../admin-api/src/keys/keys.service';
import { issueForOutbox, warnStuckEvents } from './process-outbox';
import { BATCH_SIZE, tick } from './tick';

const logger = new Logger('AdminWorker');
const STUCK_WARN_EVERY_MS = 3_600_000;

export function pollMs(env: NodeJS.ProcessEnv): number {
  const raw = env.WORKER_POLL_MS;
  if (raw === undefined) return 2000;
  const value = Number(raw.trim());
  if (!/^\d+$/.test(raw.trim()) || !Number.isSafeInteger(value) || value < 50 || value > 3_600_000) {
    throw new Error(`Environment variable WORKER_POLL_MS must be an integer between 50 and 3600000, got "${raw}"`);
  }
  return value;
}

async function main(): Promise<void> {
  assertProductionConfig(process.env);
  Logger.overrideLogger(logLevels(process.env));
  const config = loadConfig(process.env);
  const interval = pollMs(process.env);
  const pool = createPool(config.databaseUrl);
  const db = drizzle(pool, { schema });
  // Same signer code as the API; only currentSigner is used, so the audit
  // service is a placeholder the constructor requires.
  const keys = new KeysService(db, new AuditService(), new KeyStore(() => config.signingKeysDir));

  let stopping = false;
  let wake: (() => void) | null = null;
  const onSignal = (signal: string) => {
    logger.log(`${signal} received, finishing the current batch and stopping`);
    stopping = true;
    wake?.();
  };
  process.once('SIGTERM', () => onSignal('SIGTERM'));
  process.once('SIGINT', () => onSignal('SIGINT'));

  logger.log(`Outbox worker started, polling every ${interval} ms`);
  // The outbox never gives up on an event (Ruling R17), so a stuck one is only
  // visible if somebody says so: warn at start and then once an hour.
  let lastStuckWarn = Number.NEGATIVE_INFINITY;
  // When each side job last ran; lives as long as the process so intervals hold across ticks.
  const lastRun = new Map<string, number>();
  while (!stopping) {
    if (Date.now() - lastStuckWarn >= STUCK_WARN_EVERY_MS) {
      lastStuckWarn = Date.now();
      try {
        await warnStuckEvents(db);
      } catch (err) {
        logger.error(safeErrorText(err));
      }
    }
    let full = false;
    try {
      const { processed, failed, again } = await tick(db, issueForOutbox(keys), BATCH_SIZE, lastRun);
      if (processed + failed > 0) logger.log(`Batch: ${processed} processed, ${failed} failed`);
      full = again;
    } catch (err) {
      // A database outage must not kill the loop; the next tick retries.
      logger.error(safeErrorText(err));
    }
    if (stopping || full) continue;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, interval);
      wake = () => {
        clearTimeout(timer);
        resolve();
      };
    });
    wake = null;
  }
  await pool.end();
  logger.log('Outbox worker stopped');
}

if (require.main === module) {
  main().catch((err) => {
    logger.error(safeErrorText(err));
    process.exit(1);
  });
}
