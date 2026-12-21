import { join } from 'node:path';
import { INestApplication } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import request from 'supertest';
import { Db, Tx } from '../src/db/database.module';
import { postPayment } from '../src/billing/payment-posting';
import { recordSubscriptionChange } from '../src/licenses/outbox';
import { createTestApp, loginToken, seedOperator, totpFor } from './app-harness';
import { Billable, seedBankImportLine, seedBillable, seedIssuedInvoice } from './billing-fixtures';

const DAY = 86_400_000;
// The worker is another package whose tsconfig root is wider than this one, so a literal import would break this
// package's typecheck (TS6059). A computed require keeps the real worker code under test.
const { sweepSubscriptionExpiry } = require(join(__dirname, '..', '..', 'admin-worker', 'src', 'jobs', 'subscription-expiry')) as {
  sweepSubscriptionExpiry: (tx: Tx, env: NodeJS.ProcessEnv) => Promise<number>;
};
// Each race is repeated on fresh data: a race that passes once without its lock proves nothing.
const ROUNDS = 6;

interface Deferred<T = void> {
  promise: Promise<T>;
  resolve: (v: T) => void;
}
function deferred<T = void>(): Deferred<T> {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

describe('payment concurrency (real Postgres)', () => {
  let app: INestApplication;
  let db: Db;
  let token: string;
  let operatorId: string;
  let operatorTotpSecret: string;
  const actor = () => ({ id: operatorId, ip: '10.0.0.1' });

  beforeEach(async () => {
    ({ app, db } = await createTestApp());
    const op = await seedOperator(db, { email: 'finance@example.rs', roles: ['finance'] });
    operatorId = op.id;
    operatorTotpSecret = op.totpSecret;
    token = await loginToken(app, op);
  });
  afterEach(async () => {
    await app.close();
  });

  const count = async (q: ReturnType<typeof sql>) => Number((await db.execute<{ n: string }>(q)).rows[0].n);
  const today = async () => (await db.execute<{ d: string }>(sql`SELECT (now() AT TIME ZONE 'Europe/Belgrade')::date::text AS d`)).rows[0].d;
  const payHttp = async (b: Billable, invoiceId: string, amountMinor: number) =>
    request(app.getHttpServer())
      .post('/admin/v1/payments')
      .set('Authorization', `Bearer ${token}`)
      .send({ clientId: b.clientId, amountMinor, currency: 'RSD', receivedOn: await today(), allocations: [{ invoiceId, amountMinor }] });
  const postLine = (importId: string, lineId: string, b: Billable) =>
    request(app.getHttpServer())
      .post(`/admin/v1/bank-imports/${importId}/lines/${lineId}/post`)
      .set('Authorization', `Bearer ${token}`)
      .send({ clientId: b.clientId, allocations: [] });
  const statuses = (rs: Array<{ status: number }>) => rs.map((r) => r.status).sort();
  const codes = (rs: Array<{ body: { code?: string } }>) => rs.map((r) => r.body.code).filter(Boolean);

  it.each(Array.from({ length: 30 }))('Review Focus 2a: the same bank line posted twice at once gives one payment and one line_not_open #%#', async () => {
    let races = 0;
    for (let n = 0; n < ROUNDS; n++) {
      const b = await seedBillable(db);
      const line = await seedBankImportLine(db, operatorId, { amountMinor: 10_000, reference: `r${n}` });
      const results = await Promise.all([postLine(line.importId, line.lineId, b), postLine(line.importId, line.lineId, b)]);
      expect(statuses(results)).toEqual([201, 409]);
      expect(codes(results)).toEqual(['line_not_open']);
      expect(await count(sql`SELECT count(*) AS n FROM payment WHERE bank_line_id = ${line.lineId} AND status = 'posted'`)).toBe(1);
      races++;
    }
    expect(races).toBe(ROUNDS);
    expect(await count(sql`SELECT count(*) AS n FROM payment`)).toBe(ROUNDS);
  });

  it.each(Array.from({ length: 30 }))('Review Focus 2b: two full payments of one invoice at once give one success, one over_allocation, one extension #%#', async () => {
    for (let n = 0; n < ROUNDS; n++) {
      const b = await seedBillable(db, { status: 'past_due', periodEnd: new Date(Date.now() - 3 * DAY) });
      const inv = await seedIssuedInvoice(db, { subscriptionId: b.subscriptionId, totalMinor: 100_000 });
      const results = await Promise.all([payHttp(b, inv.invoiceId, 100_000), payHttp(b, inv.invoiceId, 100_000)]);
      expect(statuses(results)).toEqual([201, 409]);
      expect(codes(results)).toEqual(['over_allocation']);
      expect(await count(sql`SELECT count(*) AS n FROM payment WHERE client_id = ${b.clientId}`)).toBe(1);
      expect((await db.execute<{ status: string }>(sql`SELECT status FROM invoice WHERE id = ${inv.invoiceId}`)).rows[0].status).toBe('paid');
    }
    // Floors: one extension and one outbox row per round, never 0 and never 2.
    expect(await count(sql`SELECT count(*) AS n FROM audit_event WHERE action = 'subscription.extend'`)).toBe(ROUNDS);
    expect(await count(sql`SELECT count(*) AS n FROM outbox_event`)).toBe(ROUNDS);
  });

  it.each(Array.from({ length: 30 }))('Review Focus 2c: two 60% payments of one invoice at once: one wins, one over_allocation, invoice stays issued at 60% #%#', async () => {
    for (let n = 0; n < ROUNDS; n++) {
      const b = await seedBillable(db);
      const inv = await seedIssuedInvoice(db, { subscriptionId: b.subscriptionId, totalMinor: 100_000 });
      const results = await Promise.all([payHttp(b, inv.invoiceId, 60_000), payHttp(b, inv.invoiceId, 60_000)]);
      expect(statuses(results)).toEqual([201, 409]);
      expect(codes(results)).toEqual(['over_allocation']);
      const paid = await count(
        sql`SELECT coalesce(sum(a.amount_minor), 0) AS n FROM payment_allocation a JOIN payment p ON p.id = a.payment_id WHERE a.invoice_id = ${inv.invoiceId} AND p.status = 'posted'`,
      );
      expect(paid).toBe(60_000);
      expect((await db.execute<{ status: string }>(sql`SELECT status FROM invoice WHERE id = ${inv.invoiceId}`)).rows[0].status).toBe('issued');
    }
    expect(await count(sql`SELECT count(*) AS n FROM payment`)).toBe(ROUNDS);
  });

  // The real void route (needs a fresh TOTP): 200 when it won, 409 invoice_locked when a payment got there first.
  async function voidHttp(invoiceId: string): Promise<'voided' | 'locked'> {
    const res = await request(app.getHttpServer())
      .post(`/admin/v1/invoices/${invoiceId}/void`)
      .set('Authorization', `Bearer ${token}`)
      .set('X-TOTP', await totpFor(operatorTotpSecret))
      .send({ reason: 'race' });
    if (res.status === 200) return 'voided';
    expect([res.status, res.body.code]).toEqual([409, 'invoice_locked']);
    return 'locked';
  }

  it.each(Array.from({ length: 30 }))('a void racing a partial payment: exactly one of them wins #%#', async () => {
    const outcomes = { paymentWon: 0, voidWon: 0 };
    for (let n = 0; n < ROUNDS; n++) {
      const b = await seedBillable(db);
      const inv = await seedIssuedInvoice(db, { subscriptionId: b.subscriptionId, totalMinor: 100_000 });
      const [pay, voided] = await Promise.all([payHttp(b, inv.invoiceId, 30_000), voidHttp(inv.invoiceId)]);
      const status = (await db.execute<{ status: string }>(sql`SELECT status FROM invoice WHERE id = ${inv.invoiceId}`)).rows[0].status;
      if (pay.status === 201) {
        expect([voided, status]).toEqual(['locked', 'issued']);
        outcomes.paymentWon++;
      } else {
        expect([pay.status, pay.body.code, voided, status]).toEqual([422, 'invoice_not_open', 'voided', 'void']);
        outcomes.voidWon++;
      }
    }
    expect(outcomes.paymentWon + outcomes.voidWon).toBe(ROUNDS);
  });

  async function blockedLockWaiters(): Promise<number> {
    return count(sql`SELECT count(*) AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`);
  }
  async function waitUntilBlocked(): Promise<void> {
    for (let i = 0; i < 60; i++) {
      if ((await blockedLockWaiters()) > 0) return;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error('the second transaction never started waiting for a lock');
  }
  const lockTimeout = (tx: Tx) => tx.execute(sql`SET LOCAL lock_timeout = '5s'`);

  // A past_due subscription far past its grace, with an invoice for the next period that is still in the future.
  async function lapsed() {
    const b = await seedBillable(db, { status: 'past_due', periodEnd: new Date(Date.now() - 20 * DAY), graceDays: 7 });
    const inv = await seedIssuedInvoice(db, { subscriptionId: b.subscriptionId, totalMinor: 100_000 });
    const input = { source: 'manual' as const, clientId: b.clientId, amountMinor: 100_000, currency: 'RSD' as const, receivedOn: await today(), reference: '', note: '', allocations: [{ invoiceId: inv.invoiceId, amountMinor: 100_000 }] };
    return { b, inv, input };
  }
  const finalState = async (id: string) =>
    (await db.execute<{ status: string; matches: boolean }>(
      sql`SELECT s.status, bool_and(s.current_period_end = i.period_end) AS matches FROM subscription s JOIN invoice i ON i.subscription_id = s.id WHERE s.id = ${id} GROUP BY s.id`,
    )).rows[0];

  it.each(Array.from({ length: 30 }))('Review Focus 3: expiry sweep first, payment second: the sweep suspends, the payment still ends active #%#', async () => {
    const { b, input } = await lapsed();
    const release = deferred();
    const swept = deferred<number>();
    const sweepTx = db.transaction(async (tx) => {
      await lockTimeout(tx);
      const moved = await sweepSubscriptionExpiry(tx, process.env);
      swept.resolve(moved);
      await release.promise;
      return moved;
    });
    expect(await swept.promise).toBe(1);
    const payTx = db.transaction(async (tx) => {
      await lockTimeout(tx);
      return postPayment(tx, input, actor());
    });
    try {
      await waitUntilBlocked();
    } finally {
      // Always let the sweep finish: a stuck transaction would hold its locks and hang every later test.
      release.resolve();
    }
    const [moved, posted] = await Promise.all([sweepTx, payTx]);
    expect(moved).toBe(1);
    expect(posted.periodElapsed).toBe(false);
    expect(await finalState(b.subscriptionId)).toEqual({ status: 'active', matches: true });
  });

  it.each(Array.from({ length: 30 }))('F1: a payment over two subscriptions locks both before the feed lock, so a sweeper holding the second one cannot deadlock it #%#', async () => {
    // The old code extended in invoice-id order, so the sweeper must hold the subscription of the LARGER invoice id.
    const [x, y] = (await Promise.all([lapsed(), lapsed()])).sort((p, q) => (p.inv.invoiceId < q.inv.invoiceId ? -1 : 1));
    const input = {
      source: 'manual' as const,
      clientId: x.b.clientId,
      amountMinor: 200_000,
      currency: 'RSD' as const,
      receivedOn: await today(),
      reference: '',
      note: '',
      allocations: [{ invoiceId: x.inv.invoiceId, amountMinor: 100_000 }, { invoiceId: y.inv.invoiceId, amountMinor: 100_000 }],
    };
    // One client owns both invoices (the payment checks that).
    await db.execute(sql`UPDATE invoice SET client_id = ${x.b.clientId}::uuid WHERE id = ${y.inv.invoiceId}::uuid`);
    const holdY = deferred();
    const release = deferred();
    const sweeper = db.transaction(async (tx) => {
      await lockTimeout(tx);
      await tx.execute(sql`SELECT id FROM subscription WHERE id IN (${y.b.subscriptionId}::uuid) FOR NO KEY UPDATE`);
      holdY.resolve();
      await release.promise;
      // What the expiry sweep does next: take the feed lock.
      await recordSubscriptionChange(tx, { productId: y.b.productId, clientId: y.b.clientId, subscriptionId: y.b.subscriptionId, kind: 'updated' });
    });
    await holdY.promise;
    const payTx = db.transaction(async (tx) => {
      await lockTimeout(tx);
      return postPayment(tx, input, actor());
    });
    try {
      await waitUntilBlocked();
    } finally {
      release.resolve();
    }
    // Old code: the payment already holds the feed lock while it waits for Y, the sweeper wants it: deadlock.
    await expect(sweeper).resolves.toBeUndefined();
    await expect(payTx).resolves.toMatchObject({ id: expect.any(String) });
    expect((await db.execute<{ n: string }>(sql`SELECT count(*) AS n FROM invoice WHERE status = 'paid'`)).rows[0].n).toBe('2');
  });

  it.each(Array.from({ length: 30 }))('Review Focus 3: payment first, sweep second: the sweep skips the locked row and the payment ends active #%#', async () => {
    const { b, input } = await lapsed();
    const release = deferred();
    const paid = deferred();
    const payTx = db.transaction(async (tx) => {
      await lockTimeout(tx);
      const r = await postPayment(tx, input, actor());
      paid.resolve();
      await release.promise;
      return r;
    });
    let moved: number;
    try {
      await paid.promise;
      moved = await db.transaction(async (tx) => {
        await lockTimeout(tx);
        return sweepSubscriptionExpiry(tx, process.env);
      });
    } finally {
      release.resolve();
    }
    expect(moved).toBe(0);
    await payTx;
    expect(await finalState(b.subscriptionId)).toEqual({ status: 'active', matches: true });
    const again = await db.transaction((tx) => sweepSubscriptionExpiry(tx, process.env));
    expect(again).toBe(0);
    expect(await finalState(b.subscriptionId)).toEqual({ status: 'active', matches: true });
  });
});
