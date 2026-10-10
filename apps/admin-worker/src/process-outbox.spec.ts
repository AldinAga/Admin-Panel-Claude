import { eq } from 'drizzle-orm';
import { Pool } from 'pg';
import { EMPTY_MEMORY, evaluateLicense } from '@platform/licensing';
import type { Db, Tx } from '../../admin-api/src/db/database.module';
import * as schema from '../../admin-api/src/db/schema';
import { issueLicense } from '../../admin-api/src/licenses/license-issuer';
import { enqueueOutbox } from '../../admin-api/src/licenses/outbox';
import type { KeysService } from '../../admin-api/src/keys/keys.service';
import { resetDb, setupTestDb } from '../../admin-api/test/db-harness';
import { makeKeys, publishedKeySet, seedInstallation, seedSubscription } from '../../admin-api/test/license-fixtures';
import { IssueFn, processOutboxBatch } from './process-outbox';

const actor = { id: '00000000-0000-4000-8000-000000000001', ip: '10.0.0.1' };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('processOutboxBatch', () => {
  let pool: Pool;
  let db: Db;
  let keys: KeysService;
  let cleanup: () => Promise<void>;

  beforeAll(async () => {
    ({ pool, db } = await setupTestDb());
  });
  afterAll(async () => {
    await pool.end();
  });
  beforeEach(async () => {
    await resetDb(db);
    const made = await makeKeys(db);
    keys = made.keys;
    cleanup = made.cleanup;
    await keys.rotate(actor);
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    await cleanup();
  });

  const realIssue: IssueFn = (tx, id) => issueLicense(tx, id, keys);
  const events = () => db.select().from(schema.outboxEvent).orderBy(schema.outboxEvent.seq);
  const licenses = () => db.select().from(schema.license);
  const changed = (subscriptionId: string) => db.transaction((tx) => enqueueOutbox(tx, 'subscription.changed', { subscriptionId }));

  async function subscriptionWith(statuses: string[]) {
    const seed = await seedSubscription(db, { now: new Date() });
    const ids: string[] = [];
    for (const s of statuses) ids.push(await seedInstallation(db, seed.subscriptionId, s));
    return { seed, ids };
  }

  it('reissues a licence for every ACTIVE installation of the subscription, and only those', async () => {
    const { seed, ids } = await subscriptionWith(['active', 'active', 'revoked', 'pending']);
    await changed(seed.subscriptionId);

    const result = await processOutboxBatch(db, realIssue);

    expect(result).toEqual({ processed: 1, failed: 0 });
    const rows = await licenses();
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => r.installationId).sort()).toEqual([ids[0], ids[1]].sort());
    const [ev] = await events();
    expect(ev.processedAt).not.toBeNull();
    expect(ev.lastError).toBeNull();
  });

  it('issues a higher revision that verifies after rights changed', async () => {
    const { seed, ids } = await subscriptionWith(['active']);
    await changed(seed.subscriptionId);
    await processOutboxBatch(db, realIssue);
    await db
      .update(schema.subscription)
      .set({ removedModules: ['kds'], limitOverrides: { sms: 5 } })
      .where(eq(schema.subscription.id, seed.subscriptionId));
    await changed(seed.subscriptionId);

    await processOutboxBatch(db, realIssue);

    const [latest] = (await licenses()).filter((l) => l.revision === 2);
    const ev = evaluateLicense({
      envelope: latest.envelope,
      installationId: ids[0],
      keySet: await publishedKeySet(db),
      memory: EMPTY_MEMORY,
      now: new Date(),
    });
    expect(ev.state).toBe('VALID');
    expect(latest.payload).toMatchObject({ modules: ['pos'], limits: { installations: 1, sms: 5 } });
  });

  it('marks installation.revoked processed without issuing', async () => {
    const { ids } = await subscriptionWith(['revoked']);
    await db.transaction((tx) => enqueueOutbox(tx, 'installation.revoked', { installationId: ids[0] }));
    const issue = jest.fn<ReturnType<IssueFn>, Parameters<IssueFn>>();

    expect(await processOutboxBatch(db, issue)).toEqual({ processed: 1, failed: 0 });

    expect(issue).not.toHaveBeenCalled();
    expect((await events())[0].processedAt).not.toBeNull();
  });

  it('a throwing issue records the attempt and error and leaves the event unprocessed', async () => {
    const { seed } = await subscriptionWith(['active']);
    await changed(seed.subscriptionId);

    const result = await processOutboxBatch(db, async () => {
      throw new Error('boom');
    });

    expect(result).toEqual({ processed: 0, failed: 1 });
    const [ev] = await events();
    expect(ev).toMatchObject({ attempts: 1, processedAt: null });
    expect(ev.lastError).toContain('boom');
    expect(ev.lastError).not.toMatch(/^gave_up:/);
  });

  it('a failing event does not stop the others, and rolls back its own partial licences', async () => {
    const bad = await subscriptionWith(['active', 'active']);
    const good = await subscriptionWith(['active']);
    await changed(bad.seed.subscriptionId);
    await changed(good.seed.subscriptionId);
    let calls = 0;
    const issue: IssueFn = async (tx: Tx, id) => {
      // The bad subscription's events come first (seq order): its second
      // installation fails after the first already got a licence.
      if (bad.ids.includes(id) && ++calls === 2) throw new Error('second one fails');
      return realIssue(tx, id);
    };

    expect(await processOutboxBatch(db, issue)).toEqual({ processed: 1, failed: 1 });

    const rows = await licenses();
    expect(rows.map((r) => r.installationId)).toEqual(good.ids);
    const [first, second] = await events();
    expect(first).toMatchObject({ attempts: 1, processedAt: null });
    expect(second.processedAt).not.toBeNull();
  });

  it('after the 10th failure last_error starts with gave_up: and the event is never selected again', async () => {
    const { seed } = await subscriptionWith(['active']);
    await changed(seed.subscriptionId);
    await db.update(schema.outboxEvent).set({ attempts: 9 });
    const issue = jest.fn<ReturnType<IssueFn>, Parameters<IssueFn>>().mockRejectedValue(new Error('still broken'));

    expect(await processOutboxBatch(db, issue)).toEqual({ processed: 0, failed: 1 });

    const [ev] = await events();
    expect(ev.attempts).toBe(10);
    expect(ev.processedAt).toBeNull();
    expect(ev.lastError).toMatch(/^gave_up: .*still broken/);

    issue.mockClear();
    expect(await processOutboxBatch(db, issue)).toEqual({ processed: 0, failed: 0 });
    expect(issue).not.toHaveBeenCalled();
    expect((await events())[0].attempts).toBe(10);
  });

  it('an event at 9 attempts is still tried', async () => {
    const { seed } = await subscriptionWith(['active']);
    await changed(seed.subscriptionId);
    await db.update(schema.outboxEvent).set({ attempts: 9 });
    expect(await processOutboxBatch(db, realIssue)).toEqual({ processed: 1, failed: 0 });
  });

  it('two parallel batches over the same event issue only once (SKIP LOCKED)', async () => {
    const { seed } = await subscriptionWith(['active']);
    await changed(seed.subscriptionId);
    let calls = 0;
    const slow: IssueFn = async (tx, id) => {
      calls++;
      await sleep(300); // keep the row lock long enough for the other batch to arrive
      return realIssue(tx, id);
    };

    // Without SKIP LOCKED the second batch would WAIT for the first and only
    // then find the event processed (the single call would still look right),
    // so also require that it returned while the first was still working.
    const finished: string[] = [];
    const [a, b] = await Promise.all([
      processOutboxBatch(db, slow).then((r) => (finished.push('first'), r)),
      (async () => {
        await sleep(100);
        const r = await processOutboxBatch(db, slow);
        finished.push('second');
        return r;
      })(),
    ]);

    expect(finished).toEqual(['second', 'first']);
    expect(calls).toBe(1);
    expect(a.processed + b.processed).toBe(1);
    expect(await licenses()).toHaveLength(1);
  });

  it('honours the batch limit and takes events in seq order', async () => {
    const one = await subscriptionWith(['active']);
    const two = await subscriptionWith(['active']);
    await changed(one.seed.subscriptionId);
    await changed(two.seed.subscriptionId);

    expect(await processOutboxBatch(db, realIssue, 1)).toEqual({ processed: 1, failed: 0 });

    const rows = await licenses();
    expect(rows.map((r) => r.installationId)).toEqual(one.ids);
  });
});
