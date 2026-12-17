import { Logger } from '@nestjs/common';
import { eq, sql } from 'drizzle-orm';
import { Pool } from 'pg';
import { withTransaction, type Db } from '../../../admin-api/src/db/database.module';
import * as schema from '../../../admin-api/src/db/schema';
import { resetDb, setupTestDb } from '../../../admin-api/test/db-harness';
import { seedSubscription } from '../../../admin-api/test/license-fixtures';
import { sweepSubscriptionExpiry } from './subscription-expiry';

describe('sweepSubscriptionExpiry', () => {
  let pool: Pool;
  let db: Db;

  beforeAll(async () => {
    Logger.overrideLogger(false);
    ({ pool, db } = await setupTestDb());
  });
  afterAll(async () => {
    await pool.end();
  });
  beforeEach(async () => {
    await resetDb(db);
  });

  const sweep = () => withTransaction(db, (tx) => sweepSubscriptionExpiry(tx, process.env));

  // One subscription of its own client and product (grace 7 days), with the
  // period end and cancel_at placed relative to the DB clock.
  async function seed(opts: { status: string; endsInMinutes: number; cancelInMinutes?: number }): Promise<string> {
    const seeded = await seedSubscription(db, { now: new Date(), status: opts.status });
    await db.execute(sql`
      UPDATE subscription SET status = ${opts.status},
        current_period_start = now() - interval '365 days',
        current_period_end = now() + ${opts.endsInMinutes} * interval '1 minute',
        cancel_at = ${opts.cancelInMinutes === undefined ? null : sql`now() + ${opts.cancelInMinutes} * interval '1 minute'`}
      WHERE id = ${seeded.subscriptionId}`);
    return seeded.subscriptionId;
  }
  const statusOf = async (id: string) =>
    (await db.select({ s: schema.subscription.status }).from(schema.subscription).where(eq(schema.subscription.id, id)))[0].s;
  const count = async (table: string) => Number((await db.execute<{ n: string }>(sql`SELECT count(*) AS n FROM ${sql.raw(table)}`)).rows[0].n);

  const DAY = 24 * 60;

  it('leaves a subscription inside its period alone', async () => {
    const id = await seed({ status: 'active', endsInMinutes: 60 });
    expect(await sweep()).toBe(0);
    expect(await statusOf(id)).toBe('active');
    expect(await count('audit_event')).toBe(0);
    expect(await count('outbox_event')).toBe(0);
  });

  it('moves an expired active subscription to past_due with one audit row, one change and one outbox event', async () => {
    const id = await seed({ status: 'active', endsInMinutes: -60 });
    expect(await sweep()).toBe(1);
    expect(await statusOf(id)).toBe('past_due');

    const audits = await db.select().from(schema.auditEvent);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      actorType: 'system',
      actorId: null,
      action: 'subscription.expire',
      entityType: 'subscription',
      entityId: id,
      before: { status: 'active' },
      after: { status: 'past_due' },
    });
    const changes = await db.select().from(schema.subscriptionChange);
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({ subscriptionId: id, kind: 'updated' });
    const outbox = await db.select().from(schema.outboxEvent);
    expect(outbox).toHaveLength(1);
    expect(outbox[0]).toMatchObject({ kind: 'subscription.changed', payload: { subscriptionId: id } });
  });

  it('moves an expired trial to past_due', async () => {
    const id = await seed({ status: 'trial', endsInMinutes: -5 });
    expect(await sweep()).toBe(1);
    expect(await statusOf(id)).toBe('past_due');
  });

  it('suspends a past_due subscription only after the product grace days', async () => {
    const over = await seed({ status: 'past_due', endsInMinutes: -8 * DAY });
    const inside = await seed({ status: 'past_due', endsInMinutes: -6 * DAY });
    expect(await sweep()).toBe(1);
    expect(await statusOf(over)).toBe('suspended');
    expect(await statusOf(inside)).toBe('past_due');
    const [audit] = await db.select().from(schema.auditEvent).where(eq(schema.auditEvent.entityId, over));
    expect(audit).toMatchObject({ action: 'subscription.expire', before: { status: 'past_due' }, after: { status: 'suspended' } });
  });

  it('moves one step per run: an active row past grace becomes past_due first, then suspended', async () => {
    const id = await seed({ status: 'active', endsInMinutes: -30 * DAY });
    expect(await sweep()).toBe(1);
    expect(await statusOf(id)).toBe('past_due');
    expect(await sweep()).toBe(1);
    expect(await statusOf(id)).toBe('suspended');
  });

  it('cancels at cancel_at, records a cancelled change and audits subscription.cancel', async () => {
    const id = await seed({ status: 'active', endsInMinutes: 60, cancelInMinutes: -1 });
    expect(await sweep()).toBe(1);
    expect(await statusOf(id)).toBe('cancelled');
    const [audit] = await db.select().from(schema.auditEvent);
    expect(audit).toMatchObject({ action: 'subscription.cancel', entityId: id, before: { status: 'active' }, after: { status: 'cancelled' } });
    const [change] = await db.select().from(schema.subscriptionChange);
    expect(change).toMatchObject({ subscriptionId: id, kind: 'cancelled' });
  });

  it('cancel wins over expiry for a row that is both expired and due for cancellation', async () => {
    const id = await seed({ status: 'past_due', endsInMinutes: -8 * DAY, cancelInMinutes: -1 });
    expect(await sweep()).toBe(1);
    expect(await statusOf(id)).toBe('cancelled');
  });

  it('leaves a future cancel_at, a cancelled and a suspended subscription untouched', async () => {
    const future = await seed({ status: 'active', endsInMinutes: 60, cancelInMinutes: DAY });
    const cancelled = await seed({ status: 'cancelled', endsInMinutes: -30 * DAY, cancelInMinutes: -2 * DAY });
    const suspended = await seed({ status: 'suspended', endsInMinutes: -30 * DAY });
    expect(await sweep()).toBe(0);
    expect(await statusOf(future)).toBe('active');
    expect(await statusOf(cancelled)).toBe('cancelled');
    expect(await statusOf(suspended)).toBe('suspended');
    expect(await count('audit_event')).toBe(0);
  });

  it('handles at most 100 rows per statement and finishes the rest on the next run', async () => {
    for (let i = 0; i < 101; i++) await seed({ status: 'active', endsInMinutes: -10 });
    expect(await sweep()).toBe(100);
    expect(await sweep()).toBe(1);
    expect(await count('outbox_event')).toBe(101);
  });

  // Review T2: the two sweeps must really overlap. Sweep A keeps its transaction open after it has
  // locked and moved the row; sweep B has to finish while A is still open. Without SKIP LOCKED B would
  // wait for A's lock and the race below times out (B would also end with 0, so the result alone proves nothing).
  it('two overlapping sweeps on the same expired row make one transition and one outbox event, B never waiting for A', async () => {
    const id = await seed({ status: 'active', endsInMinutes: -60 });
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let aLocked!: () => void;
    const aHasRow = new Promise<void>((r) => (aLocked = r));
    const a = withTransaction(db, async (tx) => {
      const n = await sweepSubscriptionExpiry(tx, process.env);
      aLocked();
      await gate;
      return n;
    });
    try {
      await aHasRow;
      const timedOut = Symbol('blocked');
      const b = await Promise.race([sweep(), new Promise<symbol>((r) => setTimeout(() => r(timedOut), 3000))]);
      expect(b).toBe(0);
    } finally {
      release();
    }
    expect(await a).toBe(1);
    expect(await statusOf(id)).toBe('past_due');
    expect(await count('outbox_event')).toBe(1);
    expect(await count('audit_event')).toBe(1);
    expect(await count('subscription_change')).toBe(1);
  });
});
