import { INestApplication } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import request from 'supertest';
import { Db } from '../src/db/database.module';
import { createTestApp, loginToken, seedOperator, totpFor } from './app-harness';
import { Billable, seedBillable, seedIssuedInvoice, seedPayment } from './billing-fixtures';

const DAY = 86_400_000;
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

// A credit note against a payment, a reversal, an F9 allocation. The interleaving is forced: a side transaction
// holds one invoice row lock, the requests queue behind it (or run past it), and only then is the lock released.
describe('credit note concurrency (real Postgres)', () => {
  let app: INestApplication;
  let db: Db;
  let seq = 0;
  const http = () => request(app.getHttpServer());

  beforeEach(async () => {
    ({ app, db } = await createTestApp());
  });
  afterEach(async () => {
    await app.close();
  });

  // TOTP codes are single-use per operator and step, so every request gets its own operator.
  async function fresh() {
    const op = await seedOperator(db, { email: `fin-${++seq}@example.rs`, roles: ['finance'] });
    return { op, token: await loginToken(app, op) };
  }
  const n = async (q: ReturnType<typeof sql>) => Number((await db.execute<{ n: string }>(q)).rows[0].n);
  const row = async <T extends Record<string, unknown>>(q: ReturnType<typeof sql>) => (await db.execute<T>(q)).rows[0];

  async function credit(invoiceId: string, amountMinor: number) {
    const w = await fresh();
    return http().post(`/admin/v1/invoices/${invoiceId}/credit-notes`).set('Authorization', `Bearer ${w.token}`).set('X-TOTP', await totpFor(w.op.totpSecret)).send({ amountMinor, reason: 'race' });
  }
  async function reverse(paymentId: string) {
    const w = await fresh();
    return http().post(`/admin/v1/payments/${paymentId}/reverse`).set('Authorization', `Bearer ${w.token}`).set('X-TOTP', await totpFor(w.op.totpSecret)).send({ reason: 'race' });
  }
  async function allocate(paymentId: string, invoiceId: string, amountMinor: number) {
    const w = await fresh();
    return http().post(`/admin/v1/payments/${paymentId}/allocations`).set('Authorization', `Bearer ${w.token}`).send({ invoiceId, amountMinor });
  }
  async function payHttp(b: Billable, invoiceId: string, amountMinor: number) {
    const w = await fresh();
    const today = (await row<{ d: string }>(sql`SELECT (now() AT TIME ZONE 'Europe/Belgrade')::date::text AS d`)).d;
    return http()
      .post('/admin/v1/payments')
      .set('Authorization', `Bearer ${w.token}`)
      .send({ clientId: b.clientId, amountMinor, currency: 'RSD', receivedOn: today, allocations: [{ invoiceId, amountMinor }] });
  }

  async function holdInvoice(invoiceId: string) {
    const held = deferred();
    const release = deferred();
    const done = db.transaction(async (tx) => {
      await tx.execute(sql`SELECT id FROM invoice WHERE id = ${invoiceId}::uuid FOR UPDATE`);
      held.resolve();
      await release.promise;
    });
    await held.promise;
    return { release: release.resolve, done };
  }
  async function waitForWaiters(count: number): Promise<void> {
    for (let i = 0; i < 100; i++) {
      if ((await n(sql`SELECT count(*) AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`)) >= count) return;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error(`fewer than ${count} requests are waiting for a lock`);
  }

  const postedAllocated = (invoiceId: string) =>
    n(sql`SELECT coalesce(sum(a.amount_minor), 0) AS n FROM payment_allocation a JOIN payment p ON p.id = a.payment_id WHERE a.invoice_id = ${invoiceId}::uuid AND p.status = 'posted'`);
  const paymentCredit = async (paymentId: string) =>
    n(sql`SELECT p.amount_minor - coalesce((SELECT sum(amount_minor) FROM payment_allocation WHERE payment_id = p.id), 0) AS n FROM payment p WHERE p.id = ${paymentId}::uuid`);

  it.each(Array.from({ length: 30 }))('credit note vs reversal of the payment that paid the invoice: either order ends consistent (issued, credited, nothing allocated) #%#', async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const b = await seedBillable(db, { periodEnd: new Date(Date.now() + 2 * DAY) });
      const inv = await seedIssuedInvoice(db, { subscriptionId: b.subscriptionId, totalMinor: 1000, status: 'paid' });
      const { paymentId } = await seedPayment(db, { clientId: b.clientId, invoiceId: inv.invoiceId, amountMinor: 1000 });
      const hold = await holdInvoice(inv.invoiceId);
      let results: Array<{ status: number; body: { code?: string } }>;
      try {
        const pending = Promise.all([credit(inv.invoiceId, 300), reverse(paymentId)]);
        await waitForWaiters(2);
        hold.release();
        results = await pending;
      } finally {
        hold.release();
        await hold.done;
      }
      expect(results.map((r) => r.status)).toEqual([201, 200]);
      expect(await row(sql`SELECT status, credited_minor::int AS credited, paid_at FROM invoice WHERE id = ${inv.invoiceId}::uuid`)).toEqual({ status: 'issued', credited: 300, paid_at: null });
      expect(await postedAllocated(inv.invoiceId)).toBe(0);
      expect((await row<{ status: string }>(sql`SELECT status FROM payment WHERE id = ${paymentId}::uuid`)).status).toBe('reversed');
      expect(await n(sql`SELECT count(*) AS n FROM credit_note WHERE invoice_id = ${inv.invoiceId}::uuid`)).toBe(1);
    }
  });

  // Payment P (1200) paid invoice A (1000), so 200 is free credit. Invoice B (500) is open for the same client.
  async function f9Setup() {
    const a = await seedBillable(db, { periodEnd: new Date(Date.now() + 2 * DAY) });
    const invA = await seedIssuedInvoice(db, { subscriptionId: a.subscriptionId, totalMinor: 1000, status: 'paid' });
    const { paymentId } = await seedPayment(db, { clientId: a.clientId, invoiceId: invA.invoiceId, amountMinor: 1000 });
    await db.execute(sql`UPDATE payment SET amount_minor = 1200 WHERE id = ${paymentId}::uuid`);
    const bb = await seedBillable(db, { periodEnd: new Date(Date.now() + 2 * DAY) });
    const invB = await seedIssuedInvoice(db, { subscriptionId: bb.subscriptionId, totalMinor: 500 });
    await db.execute(sql`UPDATE subscription SET client_id = ${a.clientId}::uuid WHERE id = ${bb.subscriptionId}::uuid`);
    await db.execute(sql`UPDATE invoice SET client_id = ${a.clientId}::uuid WHERE id = ${invB.invoiceId}::uuid`);
    return { paymentId, invA, invB };
  }

  it.each(Array.from({ length: 30 }))('credit note vs F9 allocation from the same payment, allocation first: the allocation is refused (only 200 free), the credit then frees 300 #%#', async () => {
    for (let round = 0; round < 3; round++) {
      const { paymentId, invA, invB } = await f9Setup();
      const hold = await holdInvoice(invA.invoiceId); // the credit waits here, the allocation runs past it
      let credited: { status: number };
      let allocated: { status: number; body: { code?: string } };
      try {
        const creditP = credit(invA.invoiceId, 300);
        await waitForWaiters(1);
        allocated = await allocate(paymentId, invB.invoiceId, 500);
        hold.release();
        credited = await creditP;
      } finally {
        hold.release();
        await hold.done;
      }
      expect([allocated.status, allocated.body.code]).toEqual([409, 'over_allocation']);
      expect(credited.status).toBe(201);
      expect(await paymentCredit(paymentId)).toBe(500); // 1200 - 700 still allocated to A
      expect(await postedAllocated(invA.invoiceId)).toBe(700);
    }
  });

  it.each(Array.from({ length: 30 }))('credit note vs F9 allocation from the same payment, credit first: the allocation then finds the freed credit and succeeds #%#', async () => {
    for (let round = 0; round < 3; round++) {
      const { paymentId, invA, invB } = await f9Setup();
      const hold = await holdInvoice(invB.invoiceId); // the allocation holds the payment row and waits here, the credit runs past it
      let credited: { status: number };
      let allocated: { status: number };
      try {
        const allocP = allocate(paymentId, invB.invoiceId, 500);
        await waitForWaiters(1);
        credited = await credit(invA.invoiceId, 300);
        hold.release();
        allocated = await allocP;
      } finally {
        hold.release();
        await hold.done;
      }
      expect([credited.status, allocated.status]).toEqual([201, 201]);
      expect(await paymentCredit(paymentId)).toBe(0); // 700 to A + 500 to B = 1200
      expect((await row<{ status: string }>(sql`SELECT status FROM invoice WHERE id = ${invB.invoiceId}::uuid`)).status).toBe('paid');
      expect(await postedAllocated(invA.invoiceId)).toBe(700);
    }
  });

  it.each(Array.from({ length: 30 }))('credit note vs a payment on the same invoice, both queued on the invoice lock: either order keeps paid + credited within the total #%#', async () => {
    const outcomes = { paymentLanded: 0, paymentRefused: 0 };
    for (let round = 0; round < ROUNDS; round++) {
      const b = await seedBillable(db, { periodEnd: new Date(Date.now() + 2 * DAY) });
      const inv = await seedIssuedInvoice(db, { subscriptionId: b.subscriptionId, totalMinor: 1000 });
      await seedPayment(db, { clientId: b.clientId, invoiceId: inv.invoiceId, amountMinor: 700 });
      const hold = await holdInvoice(inv.invoiceId);
      let results: Array<{ status: number; body: { code?: string } }>;
      try {
        const pending = Promise.all([credit(inv.invoiceId, 300), payHttp(b, inv.invoiceId, 300)]);
        await waitForWaiters(2);
        hold.release();
        results = await pending;
      } finally {
        hold.release();
        await hold.done;
      }
      const [credited, paid] = results;
      expect(credited.status).toBe(201);
      if (paid.status === 201) {
        outcomes.paymentLanded++;
        // Payment first: the credit then released 300 of the 1000 paid, as free credit on the newest payment.
        expect(await n(sql`SELECT coalesce(sum(amount_minor), 0) AS n FROM payment WHERE client_id = ${b.clientId}::uuid AND status = 'posted'`)).toBe(1000);
      } else {
        outcomes.paymentRefused++;
        // Credit first: the 700 already paid cover the reduced invoice, so the new payment has nothing to pay.
        expect([paid.status, paid.body.code]).toEqual([409, 'over_allocation']);
      }
      expect(await row(sql`SELECT status, credited_minor::int AS credited FROM invoice WHERE id = ${inv.invoiceId}::uuid`)).toEqual({ status: 'paid', credited: 300 });
      expect(await postedAllocated(inv.invoiceId)).toBe(700);
    }
    expect(outcomes.paymentLanded + outcomes.paymentRefused).toBe(ROUNDS);
  });
});
