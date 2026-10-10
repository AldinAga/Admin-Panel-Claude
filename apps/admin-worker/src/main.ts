// admin-worker imports admin-api by relative path (../../admin-api/src) instead of
// through a package or a copy: the issuing, signing and database code then has
// exactly one source, tests need no build step, and tsc (rootDir ..) emits both
// trees under dist/. The cost is that the worker depends on admin-api's own
// dependencies, which is why its package.json repeats them.
import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { AuditService } from '../../admin-api/src/audit/audit.service';
import { loadConfig } from '../../admin-api/src/config';
import * as schema from '../../admin-api/src/db/schema';
import { KeyStore } from '../../admin-api/src/keys/key-store';
import { KeysService } from '../../admin-api/src/keys/keys.service';
import { issueLicense } from '../../admin-api/src/licenses/license-issuer';
import { processOutboxBatch } from './process-outbox';

const BATCH_SIZE = 50;
const logger = new Logger('AdminWorker');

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
  const config = loadConfig(process.env);
  const interval = pollMs(process.env);
  const pool = new Pool({ connectionString: config.databaseUrl });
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
  while (!stopping) {
    let full = false;
    try {
      const { processed, failed } = await processOutboxBatch(db, (tx, id) => issueLicense(tx, id, keys), BATCH_SIZE);
      if (processed + failed > 0) logger.log(`Batch: ${processed} processed, ${failed} failed`);
      full = processed + failed >= BATCH_SIZE;
    } catch (err) {
      // A database outage must not kill the loop; the next tick retries.
      logger.error(err instanceof Error ? (err.stack ?? err.message) : String(err));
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
    logger.error(err instanceof Error ? (err.stack ?? err.message) : String(err));
    process.exit(1);
  });
}
