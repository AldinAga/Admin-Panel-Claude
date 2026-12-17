import { INestApplication } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import request from 'supertest';
import { Db } from '../src/db/database.module';
import { createTestApp, loginToken, seedOperator } from './app-harness';
import { Billable, seedBillable, seedIssuedInvoice } from './billing-fixtures';

const DAY = 86_400_000;
const GHOST = '00000000-0000-4000-8000-0000000000aa';

// F9: an overpayment stays an unallocated credit; only the operator moves it onto a later invoice.
describe('payment credit (e2e)', () => {
  let app: INestApplication;
  let db: Db;
  const http = () => request(app.getHttpServer());
  type Who = { op: Awaited<ReturnType<typeof seedOperator>>; token: string };
  let finance: Who;

  beforeEach(async () => {
    ({ app, db } = await createTestApp());
    finance = await who('finance');
  });
  afterEach(async () => {
    await app.close();
  });

  async function who(role: string): Promise<Who> {
    const op = await seedOperator(db, { email: `${role}@example.rs`, roles: [role] });
    return { op, token: await loginToken(app, op) };
  }
  const count = async (q: ReturnType<typeof sql>) => Number((await db.execute<{ n: string }>(q)).rows[0].n);
  const rowsOf = (table: string) => count(sql`SELECT count(*) AS n FROM ${sql.raw(table)}`);
  const today = async () => (await db.execute<{ d: string }>(sql`SELECT (now() AT TIME ZONE 'Europe/Belgrade')::date::text AS d`)).rows[0].d;
  const invoiceStatus = async (id: string) => (await db.execute<{ status: string }>(sql`SELECT status FROM invoice WHERE id = ${id}`)).rows[0].status;

  async function pay(b: Billable, amountMinor: number, allocations: Array<{ invoiceId: string; amountMinor: number }>) {
    const res = await http()
      .post('/admin/v1/payments')
      .set('Authorization', `Bearer ${finance.token}`)
      .send({ clientId: b.clientId, amountMinor, currency: 'RSD', receivedOn: await today(), allocations });
    expect(res.status).toBe(201);
    return res.body as { id: string; amountMinor: number; allocatedMinor: number; creditMinor: number };
  }
  const allocate = (w: Who, paymentId: string, body: object) =>
    http().post(`/admin/v1/payments/${paymentId}/allocations`).set('Authorization', `Bearer ${w.token}`).send(body);
  const get = async (id: string) => (await http().get(`/admin/v1/payments/${id}`).set('Authorization', `Bearer ${finance.token}`).expect(200)).body;

  // One live invoice per period and subscription, so each extra invoice of the client gets its own subscription.
  async function extraInvoice(b: Billable, totalMinor: number, extra: { currency?: 'RSD' | 'EUR'; status?: 'issued' | 'paid' | 'void' } = {}) {
    const s = await seedBillable(db, { periodEnd: new Date(Date.now() + 2 * DAY) });
    await db.execute(sql`UPDATE subscription SET client_id = ${b.clientId} WHERE id = ${s.subscriptionId}`);
    return seedIssuedInvoice(db, { subscriptionId: s.subscriptionId, totalMinor, ...extra });
  }

  // A client with one invoice (total `first`) already paid in full by a payment that overshoots it by `excess`.
  async function overpaid(first = 100_000, excess = 50_000) {
    const b = await seedBillable(db, { periodEnd: new Date(Date.now() + 2 * DAY) });
    const inv = await seedIssuedInvoice(db, { subscriptionId: b.subscriptionId, totalMinor: first });
    const payment = await pay(b, first + excess, [{ invoiceId: inv.invoiceId, amountMinor: first }]);
    return { b, inv, payment };
  }

  it('an overpayment books the full excess as credit and allocates nothing else, even with another open invoice', async () => {
    const b = await seedBillable(db, { periodEnd: new Date(Date.now() + 2 * DAY) });
    const inv = await seedIssuedInvoice(db, { subscriptionId: b.subscriptionId, totalMinor: 100_000 });
    const later = await extraInvoice(b, 80_000);
    const payment = await pay(b, 150_000, [{ invoiceId: inv.invoiceId, amountMinor: 100_000 }]);

    expect(payment).toMatchObject({ amountMinor: 150_000, allocatedMinor: 100_000, creditMinor: 50_000 });
    expect(await invoiceStatus(inv.invoiceId)).toBe('paid');
    expect(await invoiceStatus(later.invoiceId)).toBe('issued');
    expect(await rowsOf('payment_allocation')).toBe(1);
    const summary = await http().get(`/admin/v1/clients/${b.clientId}/billing-summary`).set('Authorization', `Bearer ${finance.token}`).expect(200);
    expect(summary.body.currencies).toEqual([{ currency: 'RSD', openMinor: 80_000, overdueMinor: 0, creditMinor: 50_000 }]);
  });

  it('the operator allocates the credit to a later invoice: credit shrinks, invoice is paid, period extends, audit row written', async () => {
    const { b, payment } = await overpaid();
    const later = await extraInvoice(b, 30_000);
    const before = await rowsOf('audit_event');

    const res = await allocate(finance, payment.id, { invoiceId: later.invoiceId, amountMinor: 30_000 });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ allocatedMinor: 130_000, creditMinor: 20_000 });
    expect(res.body.allocations).toHaveLength(2);
    expect(await invoiceStatus(later.invoiceId)).toBe('paid');
    expect(await rowsOf('audit_event')).toBeGreaterThan(before);
    const audit = (await db.execute<{ actor_id: string; entity_id: string; after: { invoiceId: string; amountMinor: number } }>(
      sql`SELECT actor_id, entity_id, after FROM audit_event WHERE action = 'payment.allocate'`)).rows;
    expect(audit).toHaveLength(1);
    expect(audit[0].actor_id).toBe(finance.op.id);
    expect(audit[0].entity_id).toBe(payment.id);
    expect(audit[0].after).toMatchObject({ invoiceId: later.invoiceId, amountMinor: 30_000 });
    expect((await get(payment.id)).creditMinor).toBe(20_000);
    const summary = await http().get(`/admin/v1/clients/${b.clientId}/billing-summary`).set('Authorization', `Bearer ${finance.token}`).expect(200);
    expect(summary.body.currencies[0]).toMatchObject({ openMinor: 0, creditMinor: 20_000 });
  });

  it('the allocation cap: never more than the remaining credit, never more than the invoice open amount', async () => {
    const { b, payment } = await overpaid(100_000, 20_000);
    const big = await extraInvoice(b, 500_000);
    const small = await extraInvoice(b, 10_000);
    const before = [await rowsOf('payment_allocation'), await rowsOf('audit_event')];

    const overCredit = await allocate(finance, payment.id, { invoiceId: big.invoiceId, amountMinor: 20_001 });
    expect([overCredit.status, overCredit.body.code]).toEqual([409, 'over_allocation']);
    const overOpen = await allocate(finance, payment.id, { invoiceId: small.invoiceId, amountMinor: 10_001 });
    expect([overOpen.status, overOpen.body.code]).toEqual([409, 'over_allocation']);
    expect([await rowsOf('payment_allocation'), await rowsOf('audit_event')]).toEqual(before);

    // Exactly the credit is allowed, and the credit is then gone.
    expect((await allocate(finance, payment.id, { invoiceId: big.invoiceId, amountMinor: 20_000 })).status).toBe(201);
    const none = await allocate(finance, payment.id, { invoiceId: small.invoiceId, amountMinor: 1 });
    expect([none.status, none.body.code]).toEqual([409, 'over_allocation']);
    expect(await invoiceStatus(big.invoiceId)).toBe('issued');
  });

  it('a second allocation of the same payment to the same invoice adds to the existing row', async () => {
    const { b, payment } = await overpaid(100_000, 40_000);
    const big = await extraInvoice(b, 90_000);
    expect((await allocate(finance, payment.id, { invoiceId: big.invoiceId, amountMinor: 10_000 })).status).toBe(201);
    expect((await allocate(finance, payment.id, { invoiceId: big.invoiceId, amountMinor: 15_000 })).status).toBe(201);
    const row = (await db.execute<{ amount_minor: string }>(sql`SELECT amount_minor::text FROM payment_allocation WHERE payment_id = ${payment.id} AND invoice_id = ${big.invoiceId}`)).rows;
    expect(row.map((r) => r.amount_minor)).toEqual(['25000']);
    expect((await get(payment.id)).creditMinor).toBe(15_000);
  });

  it('two concurrent allocations cannot spend the same credit twice', async () => {
    const { b, payment } = await overpaid(100_000, 20_000);
    const x = await extraInvoice(b, 50_000);
    const y = await extraInvoice(b, 50_000);
    const [r1, r2] = await Promise.all([
      allocate(finance, payment.id, { invoiceId: x.invoiceId, amountMinor: 15_000 }),
      allocate(finance, payment.id, { invoiceId: y.invoiceId, amountMinor: 15_000 }),
    ]);
    expect([r1.status, r2.status].sort()).toEqual([201, 409]);
    expect((await get(payment.id)).creditMinor).toBe(5_000);
  });

  it('refuses a reversed payment, another client, another currency, a void invoice and unknown ids', async () => {
    const { b, payment } = await overpaid();
    const stranger = await seedBillable(db);
    const foreign = await seedIssuedInvoice(db, { subscriptionId: stranger.subscriptionId, totalMinor: 10_000 });
    const eurInv = await extraInvoice(b, 10_000, { currency: 'EUR' });
    const voided = await extraInvoice(b, 10_000, { status: 'void' });
    const ok = await extraInvoice(b, 10_000);
    const codes = async (id: string, body: object) => {
      const r = await allocate(finance, id, body);
      return [r.status, r.body.code];
    };
    expect(await codes(payment.id, { invoiceId: foreign.invoiceId, amountMinor: 1_000 })).toEqual([422, 'client_mismatch']);
    expect(await codes(payment.id, { invoiceId: voided.invoiceId, amountMinor: 1_000 })).toEqual([422, 'invoice_not_open']);
    expect(await codes(payment.id, { invoiceId: GHOST, amountMinor: 1_000 })).toEqual([404, 'invoice_not_found']);
    expect(await codes(GHOST, { invoiceId: ok.invoiceId, amountMinor: 1_000 })).toEqual([404, 'payment_not_found']);
    // A EUR invoice of the same client against an RSD payment.
    expect(await codes(payment.id, { invoiceId: eurInv.invoiceId, amountMinor: 1_000 })).toEqual([422, 'currency_mismatch']);

    await db.execute(sql`UPDATE payment SET status = 'reversed', reversed_at = now(), reverse_reason = 'greska' WHERE id = ${payment.id}`);
    expect(await codes(payment.id, { invoiceId: ok.invoiceId, amountMinor: 1_000 })).toEqual([409, 'payment_reversed']);
    expect((await get(payment.id)).creditMinor).toBe(0);
  });

  it('validates the body and needs invoice.write', async () => {
    const { b, payment } = await overpaid();
    const inv = await extraInvoice(b, 10_000);
    const bad: object[] = [
      { invoiceId: inv.invoiceId, amountMinor: 0 },
      { invoiceId: inv.invoiceId, amountMinor: 1.5 },
      { invoiceId: 'nope', amountMinor: 1_000 },
      { invoiceId: inv.invoiceId, amountMinor: 1_000, extra: 1 },
      { amountMinor: 1_000 },
    ];
    for (const body of bad) expect([JSON.stringify(body), (await allocate(finance, payment.id, body)).status]).toEqual([JSON.stringify(body), 422]);
    const support = await who('support');
    expect((await allocate(support, payment.id, { invoiceId: inv.invoiceId, amountMinor: 1_000 })).status).toBe(403);
    expect(await rowsOf('payment_allocation')).toBe(1);
  });
});
