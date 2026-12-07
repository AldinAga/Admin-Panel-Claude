import { INestApplication } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import request from 'supertest';
import { Db } from '../src/db/database.module';
import { createTestApp, loginToken, seedOperator } from './app-harness';
import { seedBillable, seedIssuedInvoice, seedPayment } from './billing-fixtures';

describe('client billing summary (e2e)', () => {
  let app: INestApplication;
  let db: Db;
  let token: string;
  const get = (clientId: string) => request(app.getHttpServer()).get(`/admin/v1/clients/${clientId}/billing-summary`).set('Authorization', `Bearer ${token}`);

  beforeEach(async () => {
    ({ app, db } = await createTestApp());
    token = await loginToken(app, await seedOperator(db, { email: 'ro@example.rs', roles: ['readonly'] }));
  });
  afterEach(async () => {
    await app.close();
  });

  const creditPayment = (clientId: string, amountMinor: number, currency: 'RSD' | 'EUR', receivedOn: string) =>
    db.execute(
      sql`INSERT INTO payment (client_id, amount_minor, currency, received_on, source, created_by)
          SELECT ${clientId}::uuid, ${amountMinor}::bigint, ${currency}::text, ${receivedOn}::date, 'manual', id FROM operator LIMIT 1`,
    );

  it('sums open, overdue and credit per currency, counts invoices, and reports the last payment day', async () => {
    const rsd = await seedBillable(db);
    const eur = await seedBillable(db, { currency: 'EUR' });
    // One client with both currencies, and two more subscriptions so every invoice has a period of its own
    // (one live invoice per subscription period).
    const rsd2 = await seedBillable(db);
    const rsd3 = await seedBillable(db);
    const rsd4 = await seedBillable(db);
    for (const other of [eur, rsd2, rsd3, rsd4]) {
      await db.execute(sql`UPDATE subscription SET client_id = ${rsd.clientId} WHERE id = ${other.subscriptionId}`);
    }
    const overdue = await seedIssuedInvoice(db, { subscriptionId: rsd.subscriptionId, totalMinor: 100_000, dueDate: '2020-01-01' });
    await seedIssuedInvoice(db, { subscriptionId: rsd2.subscriptionId, totalMinor: 40_000, dueDate: '2999-01-01' });
    await seedIssuedInvoice(db, { subscriptionId: eur.subscriptionId, totalMinor: 9_000, currency: 'EUR', dueDate: '2999-01-01' });
    await seedIssuedInvoice(db, { subscriptionId: rsd3.subscriptionId, totalMinor: 5_000, status: 'paid' });
    await seedIssuedInvoice(db, { subscriptionId: rsd4.subscriptionId, totalMinor: 6_000, status: 'void' });
    // 30 000 of the overdue invoice is paid: open 70 000. A payment with 25 000 unallocated is credit.
    await seedPayment(db, { clientId: rsd.clientId, invoiceId: overdue.invoiceId, amountMinor: 30_000 });
    await creditPayment(rsd.clientId, 25_000, 'RSD', '2026-11-20');
    await creditPayment(rsd.clientId, 3_000, 'EUR', '2026-11-25');
    // A reversed payment counts for nothing.
    await creditPayment(rsd.clientId, 999_000, 'RSD', '2026-12-01');
    await db.execute(sql`UPDATE payment SET status = 'reversed', reversed_at = now() WHERE amount_minor = 999000`);
    // Another client's money never leaks in.
    const stranger = await seedBillable(db);
    await seedIssuedInvoice(db, { subscriptionId: stranger.subscriptionId, totalMinor: 777, dueDate: '2020-01-01' });

    const res = await get(rsd.clientId).expect(200);
    expect(res.body).toEqual({
      currencies: [
        { currency: 'EUR', openMinor: 9_000, overdueMinor: 0, creditMinor: 3_000 },
        { currency: 'RSD', openMinor: 110_000, overdueMinor: 70_000, creditMinor: 25_000 },
      ],
      openInvoices: 3,
      overdueInvoices: 1,
      lastPaymentOn: expect.any(String),
    });
    // seedPayment stamps today, which is the newest posted payment.
    const today = (await db.execute<{ d: string }>(sql`SELECT (now() AT TIME ZONE 'Europe/Belgrade')::date::text AS d`)).rows[0].d;
    expect(res.body.lastPaymentOn).toBe(today);
  });

  it('a client with no billing rows gets an empty summary; an unknown client is 404', async () => {
    const b = await seedBillable(db);
    const res = await get(b.clientId).expect(200);
    expect(res.body).toEqual({ currencies: [], openInvoices: 0, overdueInvoices: 0, lastPaymentOn: null });
    const ghost = await get('00000000-0000-4000-8000-0000000000ee');
    expect([ghost.status, ghost.body.code]).toEqual([404, 'client_not_found']);
    const junk = await get('nope');
    expect([junk.status, junk.body.code]).toEqual([404, 'client_not_found']);
  });

  it('keeps amounts exact at 10^12 minor units', async () => {
    const b = await seedBillable(db);
    const big = 1_000_000_000_001;
    await seedIssuedInvoice(db, { subscriptionId: b.subscriptionId, totalMinor: big, dueDate: '2020-01-01' });
    const b2 = await seedBillable(db);
    await db.execute(sql`UPDATE subscription SET client_id = ${b.clientId} WHERE id = ${b2.subscriptionId}`);
    await seedIssuedInvoice(db, { subscriptionId: b2.subscriptionId, totalMinor: big });
    await creditPayment(b.clientId, big + 7, 'RSD', '2026-11-20');
    const res = await get(b.clientId).expect(200);
    expect(res.body.currencies).toEqual([{ currency: 'RSD', openMinor: 2 * big, overdueMinor: big, creditMinor: big + 7 }]);
  });
});
