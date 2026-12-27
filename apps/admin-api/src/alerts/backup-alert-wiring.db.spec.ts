import { Logger } from '@nestjs/common';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Pool } from 'pg';
import { resetDb, setupTestDb } from '../../test/db-harness';
import type { Db } from '../db/database.module';
import { WorkerAlertRunner } from './alerts-run';

// Goes through the runner's tick(), not runBackupAlert directly: dropping the runBackupAlert call from tick() fails the first two tests (the third, feature off, passes either way).
describe('backup age alert is wired into the API alert runner (real Postgres)', () => {
  const saved = { ...process.env };
  let pool: Pool;
  let db: Db;
  let dir: string;
  let file: string;
  let sent: string[];

  const stamp = (hoursAgo: number) => new Date(Date.now() - hoursAgo * 3_600_000).toISOString().replace(/\.\d{3}Z$/, 'Z');
  const writeStamp = (hoursAgo: number) => writeFile(file, JSON.stringify({ lastSuccessAt: stamp(hoursAgo) }));
  // The worker heartbeat alert shares tick() and also sends (no worker row), so only backup texts are counted.
  const backupTexts = () => sent.filter((t) => /backup/i.test(t));
  const tick = () => new WorkerAlertRunner(db).tick();

  beforeAll(async () => {
    Logger.overrideLogger(false);
    ({ pool, db } = await setupTestDb());
  });
  afterAll(async () => {
    await pool.end();
  });
  beforeEach(async () => {
    await resetDb(db);
    dir = await mkdtemp(join(tmpdir(), 'backup-alert-'));
    file = join(dir, 'last-success.json');
    sent = [];
    Object.assign(process.env, { ALERT_PROVIDER: 'telegram', TELEGRAM_BOT_TOKEN: 't', TELEGRAM_CHAT_ID: '1', BACKUP_STATUS_FILE: file });
    jest.spyOn(globalThis, 'fetch').mockImplementation((async (_url: unknown, init?: { body?: string }) => {
      sent.push((JSON.parse(String(init?.body)) as { text: string }).text);
      return { ok: true, status: 200 };
    }) as unknown as typeof fetch);
  });
  afterEach(async () => {
    process.env = { ...saved };
    jest.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  });

  it('a stale status file raises one alert, the next cycle stays quiet, a fresh stamp sends the recovery message', async () => {
    await writeStamp(30);
    await tick();
    expect(backupTexts()).toHaveLength(1);
    expect(backupTexts()[0]).toContain('Upozorenje');
    await tick();
    expect(backupTexts()).toHaveLength(1);
    await writeStamp(1);
    await tick();
    expect(backupTexts()).toHaveLength(2);
    expect(backupTexts()[1]).toBe('Oporavljeno: backup Centralnog admina je ponovo svež.');
    await tick();
    expect(backupTexts()).toHaveLength(2);
  });

  it('a missing status file alerts too, and a fresh one from the start sends nothing', async () => {
    await tick();
    expect(backupTexts()).toHaveLength(1);
    await resetDb(db);
    sent = [];
    await writeStamp(1);
    await tick();
    expect(backupTexts()).toHaveLength(0);
  });

  it('without BACKUP_STATUS_FILE the feature is off', async () => {
    delete process.env.BACKUP_STATUS_FILE;
    await tick();
    expect(backupTexts()).toHaveLength(0);
  });
});
