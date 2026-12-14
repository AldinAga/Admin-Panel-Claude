import { INestApplication } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import request from 'supertest';
import { BillingConfig } from '../src/config';
import { Db } from '../src/db/database.module';
import { suggest } from '../src/billing/bank-match';
import { createTestApp, loginToken, seedOperator, totpFor } from './app-harness';
import { Billable, seedBillable, seedIssuedInvoice } from './billing-fixtures';

const DAY = 86_400_000;

// Only where the three billing lanes meet: L1 (policy, SEF mode, client reference), L2 (EUR cash) and L3 (credit notes).
describe('billing lanes together (e2e)', () => {
  let app: INestApplication;
  let db: Db;
  const http = () => request(app.getHttpServer());
  type Who = { op: Awaited<ReturnType<typeof seedOperator>>; token: string };
  let fin: Who;
  const savedFlag = process.env.BILLING_EUR_CASH;

  async function boot(billing?: Partial<BillingConfig>) {
    process.env.BILLING_EUR_CASH = 'true';
    ({ app, db } = await createTestApp([], { billing }));
    const op = await seedOperator(db, { email: 'finance@example.rs', roles: ['finance'] });
    fin = { op, token: await loginToken(app, op) };
  }
  afterEach(async () => {
    if (savedFlag === undefined) delete process.env.BILLING_EUR_CASH;
    else process.env.BILLING_EUR_CASH = savedFlag;
    await app.close();
  });

  const q = async <T extends Record<string, unknown>>(query: ReturnType<typeof sql>) => (await db.execute<T>(query)).rows;
  const today = async () => (await q<{ d: string }>(sql`SELECT (now() AT TIME ZONE 'Europe/Belgrade')::date::text AS d`))[0].d;
  const status = async (id: string) => (await q<{ status: string }>(sql`SELECT status FROM invoice WHERE id = ${id}`))[0].status;
  const billable = (pib?: string | null) => seedBillable(db, { periodEnd: new Date(Date.now() + 2 * DAY), ...(pib === undefined ? {} : { pib }) });
  const auth = (r: request.Test) => r.set('Authorization', `Bearer ${fin.token}`);

  async function payEur(b: Billable, eurMinor: number, nbsRate: string, invoiceId: string, allocated: number) {
    return auth(http().post('/admin/v1/payments')).send({
      clientId: b.clientId, currency: 'EUR', eurMinor, nbsRate, receivedOn: await today(), allocations: [{ invoiceId, amountMinor: allocated }],
    });
  }
  async function credit(invoiceId: string, amountMinor: number) {
    return auth(http().post(`/admin/v1/invoices/${invoiceId}/credit-notes`))
      .set('X-TOTP', await totpFor(fin.op.totpSecret))
      .send({ amountMinor, reason: 'Odobrenje po reklamaciji' });
  }
  const issue = (b: Billable) => auth(http().post('/admin/v1/invoices')).send({ subscriptionId: b.subscriptionId, mode: 'next' });

  describe('EUR cash, then a credit note', () => {
    it('credit on an invoice paid by EUR cash frees RSD credit on that payment and keeps the EUR record', async () => {
      await boot();
      const b = await billable();
      const inv = await seedIssuedInvoice(db, { subscriptionId: b.subscriptionId, totalMinor: 1_172_000 });
      const paid = await payEur(b, 10_000, '117.2', inv.invoiceId, 1_172_000);
      expect(paid.status).toBe(201);
      expect(await status(inv.invoiceId)).toBe('paid');

      expect((await credit(inv.invoiceId, 300_000)).status).toBe(201);
      const pay = (await auth(http().get(`/admin/v1/payments/${paid.body.id}`)).expect(200)).body;
      expect(pay).toMatchObject({ currency: 'RSD', amountMinor: 1_172_000, eurMinor: 10_000, nbsRate: '117.2000', allocatedMinor: 872_000, creditMinor: 300_000 });
      expect((await auth(http().get(`/admin/v1/invoices/${inv.invoiceId}`)).expect(200)).body).toMatchObject({ status: 'paid', paidMinor: 872_000, creditedMinor: 300_000 });
    });

    it('a credit note completes an invoice that the derived RSD amount paid short, and the invoice flips to paid', async () => {
      await boot();
      const b = await billable();
      const inv = await seedIssuedInvoice(db, { subscriptionId: b.subscriptionId, totalMinor: 1_000 });
      // 15 EUR cents at 64.1 = 961.5, booked as 962 para: 38 short.
      expect((await payEur(b, 15, '64.1', inv.invoiceId, 962)).status).toBe(201);
      expect(await status(inv.invoiceId)).toBe('issued');
      expect((await credit(inv.invoiceId, 38)).status).toBe(201);
      expect(await status(inv.invoiceId)).toBe('paid');
    });

    it('after a full credit nothing more can be allocated to the invoice, EUR cash included', async () => {
      await boot();
      const b = await billable();
      const inv = await seedIssuedInvoice(db, { subscriptionId: b.subscriptionId, totalMinor: 1_000 });
      expect((await credit(inv.invoiceId, 1_000)).status).toBe(201);
      const res = await payEur(b, 15, '64.1', inv.invoiceId, 962);
      expect(res.status).toBeGreaterThanOrEqual(409);
      expect(await q(sql`SELECT 1 FROM payment`)).toHaveLength(0);
    });
  });

  describe('credit note and the SEF mode the invoice was issued under', () => {
    it('mode off: the invoice to a buyer with a PIB is not_applicable, and so is its credit note (nothing is sent)', async () => {
      await boot({ sefMode: 'off' });
      const b = await billable('101010101');
      const res = await issue(b);
      expect(res.status).toBe(201);
      expect(res.body.sefStatus).toBe('not_applicable');
      const note = await credit(res.body.id, 100_000);
      expect(note.status).toBe(201);
      expect(note.body).toMatchObject({ sefStatus: 'not_applicable', sefError: null });
      expect(await q(sql`SELECT 1 FROM audit_event WHERE action = 'credit_note.sef'`)).toHaveLength(0);
    });

    it('mode on: while the invoice is still pending at SEF its credit note is not_applicable (SEF holds no invoice to credit)', async () => {
      await boot({ sefMode: 'on' });
      const b = await billable('101010101');
      const res = await issue(b);
      expect(res.status).toBe(201);
      expect(res.body.sefStatus).toBe('pending');
      const note = await credit(res.body.id, 100_000);
      expect(note.status).toBe(201);
      expect(note.body).toMatchObject({ sefStatus: 'not_applicable', sefError: null });
    });

    it('mode on: once SEF holds the invoice, its credit note goes to the provider (Noop, so it fails visibly)', async () => {
      await boot({ sefMode: 'on' });
      const b = await billable('101010101');
      const res = await issue(b);
      expect(res.status).toBe(201);
      await q(sql`UPDATE invoice SET sef_status = 'sent', sef_id = 'sef-1' WHERE id = ${res.body.id}`);
      const note = await credit(res.body.id, 100_000);
      expect(note.status).toBe(201);
      expect(note.body).toMatchObject({ sefStatus: 'failed', sefError: 'sef_not_configured' });
    });
  });

  describe('client reference and bank matching', () => {
    it('an invoice issued by the API has the 17-digit client reference, and bank-match finds it before and after a credit note', async () => {
      await boot();
      const b = await billable();
      const res = await issue(b);
      expect(res.status).toBe(201);
      const ref: string = res.body.reference;
      expect(ref).toMatch(/^[0-9]{17}$/);
      const total: number = res.body.totalMinor;
      const run = (rows: Array<{ reference: string; amountMinor: number }>) =>
        db.transaction((tx) => suggest(tx, rows.map((r) => ({ ...r, currency: 'RSD' as const }))));

      expect(await run([{ reference: ref, amountMinor: total }, { reference: `97 ${ref}`, amountMinor: total }])).toEqual([
        { invoiceId: res.body.id, matchExact: true },
        { invoiceId: res.body.id, matchExact: true },
      ]);
      expect((await credit(res.body.id, 200_000)).status).toBe(201);
      // Open amount is now total minus the credit: the old total is a suggestion, not an exact match.
      expect(await run([{ reference: ref, amountMinor: total - 200_000 }, { reference: ref, amountMinor: total }])).toEqual([
        { invoiceId: res.body.id, matchExact: true },
        { invoiceId: res.body.id, matchExact: false },
      ]);
    });

    it('two invoices of one client carry the same client part and different invoice parts', async () => {
      await boot();
      const b = await billable();
      const first = await issue(b);
      await db.execute(sql`UPDATE subscription SET current_period_end = current_period_end + interval '1 month' WHERE id = ${b.subscriptionId}`);
      const second = await issue(b);
      expect([first.status, second.status]).toEqual([201, 201]);
      expect(second.body.reference.slice(2, 8)).toBe(first.body.reference.slice(2, 8));
      expect(second.body.reference).not.toBe(first.body.reference);
    });
  });
});
