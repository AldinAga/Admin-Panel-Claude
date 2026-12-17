import { Logger } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { Pool } from 'pg';
import { withTransaction, type Db } from '../../../admin-api/src/db/database.module';
import { BILLING_ENV, seedBillable } from '../../../admin-api/test/billing-fixtures';
import { resetDb, setupTestDb } from '../../../admin-api/test/db-harness';
import { issueInvoice } from '../../../admin-api/src/billing/invoice-issuer';
import { parseBillingConfig } from '../../../admin-api/src/config';
import { JOBS, runDueJobs } from '../jobs';
import { generateInvoices, resetGenerationBackoff } from './invoice-generation';

const inDays = (n: number) => new Date(Date.now() + n * 86_400_000);

describe('generateInvoices (real PG)', () => {
  let pool: Pool;
  let db: Db;
  const ON: NodeJS.ProcessEnv = { ...BILLING_ENV, BILLING_AUTO_INVOICE: 'true' };

  beforeAll(async () => {
    ({ pool, db } = await setupTestDb());
  });
  afterAll(async () => {
    await pool.end();
  });
  beforeEach(async () => {
    Logger.overrideLogger(false);
    await resetDb(db);
    resetGenerationBackoff();
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    await db.execute(sql`DROP TRIGGER IF EXISTS p4_fail_invoice ON invoice`);
    await db.execute(sql`DROP FUNCTION IF EXISTS p4_fail_invoice()`);
  });

  const sweep = (env: NodeJS.ProcessEnv = ON) => generateInvoices(db, env);
  const invoiceCount = async () => Number((await db.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM invoice`)).rows[0].n);

  it('writes nothing while BILLING_AUTO_INVOICE is off, although a subscription is due', async () => {
    await seedBillable(db, { periodEnd: inDays(5) });
    expect(await sweep(BILLING_ENV)).toBe(0);
    expect(await sweep({ ...BILLING_ENV, BILLING_AUTO_INVOICE: 'false' })).toBe(0);
    expect(await invoiceCount()).toBe(0);
    // The same subscription is invoiced once the switch is on: the first zeros were the switch, not an empty window.
    expect(await sweep()).toBe(1);
  });

  it('writes nothing and says why when the seller is not configured', async () => {
    await seedBillable(db, { periodEnd: inDays(5) });
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    // No BILLING_SELLER_* at all (a partial seller is a config error, not this case).
    expect(await sweep({ BILLING_AUTO_INVOICE: 'true' })).toBe(0);
    expect(await invoiceCount()).toBe(0);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toMatch(/seller/i);
  });

  // A fixed clock: Belgrade 10 February 2027, 11:00. Issue day 15 means a period ending (starting the next one) in
  // February was due from 15 January, one ending in March is due from 15 February.
  const AT = new Date('2027-02-10T10:00:00Z');
  const atDays = (n: number) => new Date(AT.getTime() + n * 86_400_000);

  it('invoices exactly the subscriptions that reached their issue day and are inside the grace days', async () => {
    const due = await seedBillable(db, { periodEnd: atDays(5) });
    await seedBillable(db, { periodEnd: atDays(20) });
    await seedBillable(db, { periodEnd: atDays(5), price: 0 });
    const cancelling = await seedBillable(db, { periodEnd: atDays(5) });
    await db.execute(sql`UPDATE subscription SET cancel_at = current_period_end - interval '1 day' WHERE id = ${cancelling.subscriptionId}`);
    await seedBillable(db, { periodEnd: atDays(5), status: 'suspended' });
    await seedBillable(db, { periodEnd: atDays(5), status: 'cancelled' });
    // RSD only: a legacy EUR plan is skipped instead of failing every hour.
    await seedBillable(db, { periodEnd: atDays(5), currency: 'EUR' });
    const lapsed = await seedBillable(db, { periodEnd: atDays(-3), status: 'past_due', graceDays: 7 });
    await seedBillable(db, { periodEnd: atDays(-30), status: 'past_due', graceDays: 7 });
    const cancelAfter = await seedBillable(db, { periodEnd: atDays(5) });
    await db.execute(sql`UPDATE subscription SET cancel_at = current_period_end + interval '1 day' WHERE id = ${cancelAfter.subscriptionId}`);

    expect(await generateInvoices(db, ON, 100, AT)).toBe(3);
    const rows = (await db.execute<{ subscription_id: string }>(sql`SELECT subscription_id FROM invoice`)).rows.map((r) => r.subscription_id).sort();
    expect(rows).toEqual([due.subscriptionId, lapsed.subscriptionId, cancelAfter.subscriptionId].sort());
  });

  it('writes the invoice with a system audit row and waits for the 15th of the month before the period', async () => {
    // The period starts 1 March 00:00 Belgrade (28 February 23:00 UTC): issued from 15 February 00:00 Belgrade.
    await seedBillable(db, { periodEnd: new Date('2027-02-28T23:00:00Z') });
    expect(await generateInvoices(db, ON, 100, new Date('2027-02-14T22:59:59Z'))).toBe(0);
    expect(await generateInvoices(db, ON, 100, new Date('2027-02-14T23:00:00Z'))).toBe(1);
    const audits = (await db.execute<{ action: string; actor_type: string; actor_id: string | null }>(sql`SELECT action, actor_type, actor_id FROM audit_event`)).rows;
    expect(audits).toEqual([{ action: 'invoice.issue', actor_type: 'system', actor_id: null }]);
    const inv = (await db.execute<{ created_by: string | null; status: string }>(sql`SELECT created_by, status FROM invoice`)).rows;
    expect(inv).toEqual([{ created_by: null, status: 'issued' }]);
  });

  it('is idempotent: a second run writes nothing new (Review Focus 5)', async () => {
    await seedBillable(db, { periodEnd: inDays(5) });
    await seedBillable(db, { periodEnd: inDays(6) });
    expect(await sweep()).toBe(2);
    expect(await sweep()).toBe(0);
    expect(await invoiceCount()).toBe(2);
  });

  it('F2: a period whose only invoice was voided is not re-issued automatically; a manual issue still can be', async () => {
    const b = await seedBillable(db, { periodEnd: inDays(5) });
    expect(await sweep()).toBe(1);
    await db.execute(sql`UPDATE invoice SET status = 'void', voided_at = now(), void_reason = 'wrong price'`);
    expect(await sweep()).toBe(0);
    expect(await invoiceCount()).toBe(1);
    await withTransaction(db, (tx) => issueInvoice(tx, { subscriptionId: b.subscriptionId, mode: 'next' }, null, parseBillingConfig(ON)));
    expect(await invoiceCount()).toBe(2);
  });

  it('skips and logs one bad subscription while the others are invoiced, with no gap in numbers', async () => {
    const a = await seedBillable(db, { periodEnd: inDays(4) });
    const bad = await seedBillable(db, { periodEnd: inDays(5) });
    const c = await seedBillable(db, { periodEnd: inDays(6) });
    await db.execute(
      sql.raw(`CREATE FUNCTION p4_fail_invoice() RETURNS trigger LANGUAGE plpgsql AS $fn$
        BEGIN
          IF NEW.subscription_id = '${bad.subscriptionId}' THEN RAISE EXCEPTION 'forced failure'; END IF;
          RETURN NEW;
        END $fn$`),
    );
    await db.execute(sql.raw(`CREATE TRIGGER p4_fail_invoice BEFORE INSERT ON invoice FOR EACH ROW EXECUTE FUNCTION p4_fail_invoice()`));
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);

    expect(await sweep()).toBe(2);
    const rows = (await db.execute<{ subscription_id: string; suffix: number }>(sql`SELECT subscription_id, substr(number, 6)::int AS suffix FROM invoice ORDER BY number`)).rows;
    expect(rows.map((r) => r.subscription_id).sort()).toEqual([a.subscriptionId, c.subscriptionId].sort());
    expect(rows.map((r) => r.suffix)).toEqual([1, 2]);
    expect(error).toHaveBeenCalledTimes(1);
    expect(String(error.mock.calls[0][0])).toContain(bad.subscriptionId);
  });

  it('F8: a subscription that keeps failing backs off and does not starve the ones behind it', async () => {
    const bad = await seedBillable(db, { periodEnd: inDays(4) });
    const good = await seedBillable(db, { periodEnd: inDays(5) });
    await db.execute(
      sql.raw(`CREATE FUNCTION p4_fail_invoice() RETURNS trigger LANGUAGE plpgsql AS $fn$
        BEGIN
          IF NEW.subscription_id = '${bad.subscriptionId}' THEN RAISE EXCEPTION 'forced failure'; END IF;
          RETURN NEW;
        END $fn$`),
    );
    await db.execute(sql.raw(`CREATE TRIGGER p4_fail_invoice BEFORE INSERT ON invoice FOR EACH ROW EXECUTE FUNCTION p4_fail_invoice()`));
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);

    // Batch of 1: the bad subscription is first by period end and fills the whole batch.
    expect(await generateInvoices(db, ON, 1)).toBe(0);
    expect(await generateInvoices(db, ON, 1)).toBe(1);
    const rows = (await db.execute<{ subscription_id: string }>(sql`SELECT subscription_id FROM invoice`)).rows;
    expect(rows.map((r) => r.subscription_id)).toEqual([good.subscriptionId]);
    // Backed off: the failing one was tried once, not on every run.
    expect(await generateInvoices(db, ON, 1)).toBe(0);
    expect(error).toHaveBeenCalledTimes(1);
  });

  it('I1/B25: a manual issue holding one subscription does not deadlock with a batch, and the batch does not hold the counter', async () => {
    const s1 = await seedBillable(db, { periodEnd: inDays(4) });
    const s2 = await seedBillable(db, { periodEnd: inDays(5) });
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const job = JOBS.filter((j) => j.name === 'invoice-generation');
    const config = parseBillingConfig(ON);

    // The operator side: a request that already holds S2 and will want the counter next.
    let worker: Promise<unknown> = Promise.resolve();
    const manual = db.transaction(async (tx) => {
      await tx.execute(sql`SELECT 1 FROM subscription WHERE id = ${s2.subscriptionId}::uuid FOR NO KEY UPDATE`);
      worker = runDueJobs(db, job, new Map(), ON);
      // Wait until the worker is blocked on S2 (it has finished S1 by then).
      for (let i = 0; i < 100; i++) {
        const { rows } = await db.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND state = 'active'`);
        if (rows[0].n > 0) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      await issueInvoice(tx, { subscriptionId: s2.subscriptionId, mode: 'next' }, null, config);
    });
    await manual;
    await worker;

    expect(error).not.toHaveBeenCalled();
    const rows = (await db.execute<{ subscription_id: string }>(sql`SELECT subscription_id FROM invoice ORDER BY number`)).rows;
    expect(rows.map((r) => r.subscription_id).sort()).toEqual([s1.subscriptionId, s2.subscriptionId].sort());
  });

  it('B1: every automatic invoice is due no later than the end of the grace period', async () => {
    await seedBillable(db, { periodEnd: inDays(5) });
    await seedBillable(db, { periodEnd: inDays(-3), status: 'past_due', graceDays: 7 });
    await seedBillable(db, { periodEnd: inDays(9) });
    expect(await sweep()).toBe(3);
    const rows = (
      await db.execute<{ ok: boolean }>(sql`
        SELECT i.due_date <= ((s.current_period_end + make_interval(days => p.grace_days)) AT TIME ZONE 'Europe/Belgrade')::date AS ok
        FROM invoice i JOIN subscription s ON s.id = i.subscription_id JOIN product p ON p.id = s.product_id`)
    ).rows;
    expect(rows).toHaveLength(3);
    expect(rows.every((r) => r.ok)).toBe(true);
  });
});
