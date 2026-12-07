import { Logger } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { Pool } from 'pg';
import { withTransaction, type Db } from '../../../admin-api/src/db/database.module';
import { BILLING_ENV, seedBillable } from '../../../admin-api/test/billing-fixtures';
import { resetDb, setupTestDb } from '../../../admin-api/test/db-harness';
import { sweepInvoiceGeneration } from './invoice-generation';

const inDays = (n: number) => new Date(Date.now() + n * 86_400_000);

describe('sweepInvoiceGeneration (real PG)', () => {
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
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    await db.execute(sql`DROP TRIGGER IF EXISTS p4_fail_invoice ON invoice`);
    await db.execute(sql`DROP FUNCTION IF EXISTS p4_fail_invoice()`);
  });

  const sweep = (env: NodeJS.ProcessEnv = ON) => withTransaction(db, (tx) => sweepInvoiceGeneration(tx, env));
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

  it('invoices exactly the subscriptions inside the window (lead days and grace days)', async () => {
    const due = await seedBillable(db, { periodEnd: inDays(5) });
    await seedBillable(db, { periodEnd: inDays(20) });
    await seedBillable(db, { periodEnd: inDays(5), price: 0 });
    const cancelling = await seedBillable(db, { periodEnd: inDays(5) });
    await db.execute(sql`UPDATE subscription SET cancel_at = current_period_end - interval '1 day' WHERE id = ${cancelling.subscriptionId}`);
    await seedBillable(db, { periodEnd: inDays(5), status: 'suspended' });
    await seedBillable(db, { periodEnd: inDays(5), status: 'cancelled' });
    const lapsed = await seedBillable(db, { periodEnd: inDays(-3), status: 'past_due', graceDays: 7 });
    await seedBillable(db, { periodEnd: inDays(-30), status: 'past_due', graceDays: 7 });
    const cancelAfter = await seedBillable(db, { periodEnd: inDays(5) });
    await db.execute(sql`UPDATE subscription SET cancel_at = current_period_end + interval '1 day' WHERE id = ${cancelAfter.subscriptionId}`);

    expect(await sweep()).toBe(3);
    const rows = (await db.execute<{ subscription_id: string }>(sql`SELECT subscription_id FROM invoice`)).rows.map((r) => r.subscription_id).sort();
    expect(rows).toEqual([due.subscriptionId, lapsed.subscriptionId, cancelAfter.subscriptionId].sort());
  });

  it('writes the invoice with a system audit row and respects the lead-days setting', async () => {
    await seedBillable(db, { periodEnd: inDays(5) });
    expect(await sweep({ ...ON, BILLING_LEAD_DAYS: '2' })).toBe(0);
    expect(await sweep({ ...ON, BILLING_LEAD_DAYS: '6' })).toBe(1);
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
