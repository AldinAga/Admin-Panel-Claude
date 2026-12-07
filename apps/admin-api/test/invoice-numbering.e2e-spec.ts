import { INestApplication } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import request from 'supertest';
import { Db } from '../src/db/database.module';
import { createTestApp, loginToken, seedOperator } from './app-harness';
import { seedBillable } from './billing-fixtures';

const inDays = (n: number) => new Date(Date.now() + n * 86_400_000);

// Review Focus 1: invoice numbers are unique and gapless, and one subscription period is billed once.
describe('invoice numbering (e2e, real PG)', () => {
  let app: INestApplication;
  let db: Db;
  let token: string;
  const http = () => request(app.getHttpServer());
  const issue = (subscriptionId: string, mode: 'next' | 'renew' = 'next') =>
    http().post('/admin/v1/invoices').set('Authorization', `Bearer ${token}`).send({ subscriptionId, mode });

  beforeEach(async () => {
    ({ app, db } = await createTestApp());
    token = await loginToken(app, await seedOperator(db, { email: 'finance@example.rs', roles: ['finance'] }));
  });
  afterEach(async () => {
    await db.execute(sql`DROP TRIGGER IF EXISTS p4_fail_invoice ON invoice`);
    await db.execute(sql`DROP FUNCTION IF EXISTS p4_fail_invoice()`);
    await app.close();
  });

  const counter = async () =>
    Number((await db.execute<{ last: number }>(sql`SELECT coalesce(max(last), 0) AS last FROM invoice_number_counter`)).rows[0].last);
  const suffix = (n: string) => Number(n.split('-')[1]);

  it('20 concurrent invoices for 20 subscriptions get 20 distinct numbers in one contiguous range', async () => {
    const before = await counter();
    const subs = [];
    for (let i = 0; i < 20; i++) subs.push(await seedBillable(db, { periodEnd: inDays(5) }));
    const results = await Promise.all(subs.map((s) => issue(s.subscriptionId)));
    expect(results.map((r) => r.status)).toEqual(Array(20).fill(201));
    const numbers = results.map((r) => suffix(r.body.number)).sort((a, b) => a - b);
    expect(numbers).toHaveLength(20);
    expect(numbers).toEqual(Array.from({ length: 20 }, (_, i) => before + 1 + i));
    expect(new Set(results.map((r) => r.body.reference)).size).toBe(20);
    expect(await counter()).toBe(before + 20);
  });

  it('two concurrent renew requests for one subscription give one invoice and one 409', async () => {
    const b = await seedBillable(db, { status: 'suspended', periodEnd: inDays(-40) });
    const res = await Promise.all([issue(b.subscriptionId, 'renew'), issue(b.subscriptionId, 'renew')]);
    expect(res.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(res.find((r) => r.status === 409)!.body.code).toBe('invoice_exists');
    const { rows } = await db.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM invoice WHERE subscription_id = ${b.subscriptionId}`);
    expect(rows[0].n).toBe(1);
    expect(await counter()).toBe(1);
  });

  it('two concurrent next requests for one subscription give one invoice and one 409', async () => {
    const b = await seedBillable(db, { periodEnd: inDays(4) });
    const res = await Promise.all([issue(b.subscriptionId), issue(b.subscriptionId)]);
    expect(res.map((r) => r.status).sort()).toEqual([201, 409]);
    const { rows } = await db.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM invoice WHERE subscription_id = ${b.subscriptionId}`);
    expect(rows[0].n).toBe(1);
    expect(await counter()).toBe(1);
  });

  it('a failure after the number was taken leaves no gap', async () => {
    const good1 = await seedBillable(db, { periodEnd: inDays(5) });
    const bad = await seedBillable(db, { periodEnd: inDays(5) });
    const good2 = await seedBillable(db, { periodEnd: inDays(5) });
    const first = await issue(good1.subscriptionId);
    expect(first.status).toBe(201);

    // The trigger fires on the invoice INSERT, i.e. after nextInvoiceNumber already incremented the counter.
    await db.execute(
      sql.raw(`CREATE FUNCTION p4_fail_invoice() RETURNS trigger LANGUAGE plpgsql AS $fn$
        BEGIN
          IF NEW.subscription_id = '${bad.subscriptionId}' THEN RAISE EXCEPTION 'forced failure'; END IF;
          RETURN NEW;
        END $fn$`),
    );
    await db.execute(sql.raw(`CREATE TRIGGER p4_fail_invoice BEFORE INSERT ON invoice FOR EACH ROW EXECUTE FUNCTION p4_fail_invoice()`));

    const failed = await issue(bad.subscriptionId);
    expect(failed.status).toBe(500);
    const second = await issue(good2.subscriptionId);
    expect(second.status).toBe(201);
    expect([suffix(first.body.number), suffix(second.body.number)]).toEqual([1, 2]);
    expect(await counter()).toBe(2);
  });
});
