import { INestApplication } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import request from 'supertest';
import { Db } from '../src/db/database.module';
import { createTestApp, loginToken, seedOperator, totpFor } from './app-harness';
import { Billable, seedBankImportLine, seedBillable, seedIssuedInvoice } from './billing-fixtures';

const DAY = 86_400_000;

// Cash paid in EUR: the operator enters the NBS middle rate, the RSD amount is derived (half up to the para)
// and is the only amount that is allocated or credited. The EUR amount and the rate are kept as a record.
describe('EUR cash payments (e2e)', () => {
  let app: INestApplication;
  let db: Db;
  const http = () => request(app.getHttpServer());
  type Who = { op: Awaited<ReturnType<typeof seedOperator>>; token: string };
  let finance: Who;
  const savedFlag = process.env.BILLING_EUR_CASH;

  beforeEach(async () => {
    process.env.BILLING_EUR_CASH = 'true';
    ({ app, db } = await createTestApp());
    const op = await seedOperator(db, { email: 'finance@example.rs', roles: ['finance'] });
    finance = { op, token: await loginToken(app, op) };
  });
  afterEach(async () => {
    if (savedFlag === undefined) delete process.env.BILLING_EUR_CASH;
    else process.env.BILLING_EUR_CASH = savedFlag;
    await app.close();
  });

  const count = async (q: ReturnType<typeof sql>) => Number((await db.execute<{ n: string }>(q)).rows[0].n);
  const rowsOf = (table: string) => count(sql`SELECT count(*) AS n FROM ${sql.raw(table)}`);
  const today = async () => (await db.execute<{ d: string }>(sql`SELECT (now() AT TIME ZONE 'Europe/Belgrade')::date::text AS d`)).rows[0].d;
  const invoiceStatus = async (id: string) => (await db.execute<{ status: string }>(sql`SELECT status FROM invoice WHERE id = ${id}`)).rows[0].status;
  const billable = () => seedBillable(db, { periodEnd: new Date(Date.now() + 2 * DAY) });

  const eurBody = async (b: Billable, eurMinor: unknown, nbsRate: unknown, extra: object = {}) => ({
    clientId: b.clientId,
    currency: 'EUR',
    eurMinor,
    nbsRate,
    receivedOn: await today(),
    ...extra,
  });
  const payEur = async (b: Billable, eurMinor: unknown, nbsRate: unknown, extra: object = {}) =>
    http().post('/admin/v1/payments').set('Authorization', `Bearer ${finance.token}`).send(await eurBody(b, eurMinor, nbsRate, extra));
  const allocate = (paymentId: string, body: object) =>
    http().post(`/admin/v1/payments/${paymentId}/allocations`).set('Authorization', `Bearer ${finance.token}`).send(body);
  const reverse = async (id: string) =>
    http().post(`/admin/v1/payments/${id}/reverse`).set('Authorization', `Bearer ${finance.token}`).set('X-TOTP', await totpFor(finance.op.totpSecret)).send({ reason: 'Pogrešan kurs' });
  const row = async (id: string) =>
    (await db.execute<{ amount_minor: string; currency: string; eur_minor: string | null; nbs_rate: string | null; status: string }>(
      sql`SELECT amount_minor::text, currency, eur_minor::text, nbs_rate::text, status FROM payment WHERE id = ${id}`)).rows[0];

  it('derives the RSD amount, allocates it to an RSD invoice, and records the EUR amount, the rate and the note', async () => {
    const b = await billable();
    const inv = await seedIssuedInvoice(db, { subscriptionId: b.subscriptionId, totalMinor: 1_172_000 });
    const res = await payEur(b, 10_000, '117.2', { note: 'Gotovina na šalteru', reference: 'KES-9', allocations: [{ invoiceId: inv.invoiceId, amountMinor: 1_172_000 }] });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      source: 'manual',
      currency: 'RSD',
      amountMinor: 1_172_000,
      eurMinor: 10_000,
      nbsRate: '117.2000',
      allocatedMinor: 1_172_000,
      creditMinor: 0,
      note: 'Gotovina na šalteru',
      reference: 'KES-9',
    });
    expect(await row(res.body.id)).toEqual({ amount_minor: '1172000', currency: 'RSD', eur_minor: '10000', nbs_rate: '117.2000', status: 'posted' });
    expect(await invoiceStatus(inv.invoiceId)).toBe('paid');
    const audit = (await db.execute<{ after: Record<string, unknown> }>(sql`SELECT after FROM audit_event WHERE action = 'payment.post'`)).rows;
    expect(audit).toHaveLength(1);
    expect(audit[0].after).toMatchObject({ currency: 'RSD', amountMinor: 1_172_000, eurMinor: 10_000, nbsRate: '117.2000' });
    // An RSD payment carries no EUR record.
    const plain = await http().post('/admin/v1/payments').set('Authorization', `Bearer ${finance.token}`)
      .send({ clientId: b.clientId, amountMinor: 5_000, currency: 'RSD', receivedOn: await today() });
    expect(plain.body).toMatchObject({ eurMinor: null, nbsRate: null });
  });

  // eurMinor is euro cents, the rate is RSD per EUR, the result is para: round half up, never half-even, never float.
  it.each([
    [1, '118.5000', 119], // tie, floor is even
    [1, '117.5000', 118], // tie, floor is odd
    [1, '117.4999', 117], // just under a tie
    [15, '64.1000', 962], // 961.5: a double product gives 961.4999...
    [3, '100.1667', 301],
    [123_456, '117.1234', 14_459_586],
  ])('%j EUR cents at %s books %j para', async (eur, rate, rsd) => {
    const b = await billable();
    const res = await payEur(b, eur, rate);
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ amountMinor: rsd, creditMinor: rsd, currency: 'RSD' });
  });

  it('an allocation of exactly the rounded-up amount is accepted, one para more is not', async () => {
    const b = await billable();
    const inv = await seedIssuedInvoice(db, { subscriptionId: b.subscriptionId, totalMinor: 962 });
    const over = await payEur(b, 15, '64.1', { allocations: [{ invoiceId: inv.invoiceId, amountMinor: 963 }] });
    expect([over.status, over.body.code]).toEqual([409, 'over_allocation']);
    expect(await rowsOf('payment')).toBe(0);
    const ok = await payEur(b, 15, '64.1', { allocations: [{ invoiceId: inv.invoiceId, amountMinor: 962 }] });
    expect(ok.status).toBe(201);
    expect(ok.body).toMatchObject({ amountMinor: 962, allocatedMinor: 962, creditMinor: 0 });
    expect(await invoiceStatus(inv.invoiceId)).toBe('paid');
  });

  it('accepts the rate bounds', async () => {
    const b = await billable();
    expect((await payEur(b, 2, '50', { reference: 'a' })).body.amountMinor).toBe(100);
    expect((await payEur(b, 2, '300.0000', { reference: 'b' })).body.amountMinor).toBe(600);
  });

  it('refuses a bad rate, a bad EUR amount and mixed fields, and writes nothing', async () => {
    const b = await billable();
    const auditBefore = await rowsOf('audit_event');
    const bad: Array<[string, unknown, unknown, object]> = [
      ['rate below 50', 10_000, '49.9999', {}],
      ['rate above 300', 10_000, '300.0001', {}],
      ['five decimals', 10_000, '117.12345', {}],
      ['comma', 10_000, '117,2', {}],
      ['empty', 10_000, '', {}],
      ['number, not a string', 10_000, 117.2, {}],
      ['missing rate', 10_000, undefined, {}],
      ['null rate', 10_000, null, {}],
      ['exponent', 10_000, '1e2', {}],
      ['negative', 10_000, '-117', {}],
      ['missing EUR amount', undefined, '117.2', {}],
      ['zero EUR', 0, '117.2', {}],
      ['fractional EUR cents', 1.5, '117.2', {}],
      ['string EUR', '100', '117.2', {}],
      ['derived above the ceiling', 10_000_000_000_000, '50', {}],
      ['RSD amount sent with EUR', 10_000, '117.2', { amountMinor: 1_172_000 }],
      ['unknown field', 10_000, '117.2', { foo: 1 }],
    ];
    for (const [name, eur, rate, extra] of bad) {
      const r = await payEur(b, eur, rate, extra);
      expect([name, r.status]).toEqual([name, 422]);
    }
    // The EUR fields mean nothing on an RSD payment.
    const rsd = await http().post('/admin/v1/payments').set('Authorization', `Bearer ${finance.token}`)
      .send({ clientId: b.clientId, amountMinor: 1_000, currency: 'RSD', receivedOn: await today(), eurMinor: 10, nbsRate: '117.2' });
    expect(rsd.status).toBe(422);
    expect(await rowsOf('payment')).toBe(0);
    expect(await rowsOf('audit_event')).toBe(auditBefore);
  });

  it('is refused with eur_cash_disabled when the flag is not exactly true, and the same body is accepted when it is', async () => {
    const b = await billable();
    const auditBefore = await rowsOf('audit_event');
    const inv = await seedIssuedInvoice(db, { subscriptionId: b.subscriptionId, totalMinor: 1_172_000 });
    const body = { allocations: [{ invoiceId: inv.invoiceId, amountMinor: 1_172_000 }] };
    for (const flag of [undefined, '', 'false', '0', 'yes', 'TRUE']) {
      if (flag === undefined) delete process.env.BILLING_EUR_CASH;
      else process.env.BILLING_EUR_CASH = flag;
      const r = await payEur(b, 10_000, '117.2', body);
      expect([String(flag), r.status, r.body.code]).toEqual([String(flag), 422, 'eur_cash_disabled']);
    }
    // Refused before anything else is looked at, even with a bad rate.
    delete process.env.BILLING_EUR_CASH;
    expect((await payEur(b, 10_000, 'zzz')).body.code).toBe('eur_cash_disabled');
    expect(await rowsOf('payment')).toBe(0);
    expect(await rowsOf('audit_event')).toBe(auditBefore);
    // RSD payments never depend on the flag.
    const rsd = await http().post('/admin/v1/payments').set('Authorization', `Bearer ${finance.token}`)
      .send({ clientId: b.clientId, amountMinor: 1_000, currency: 'RSD', receivedOn: await today() });
    expect(rsd.status).toBe(201);
    process.env.BILLING_EUR_CASH = 'true';
    expect((await payEur(b, 10_000, '117.2', body)).status).toBe(201);
  });

  it('reversing reverses the RSD amount and keeps the EUR amount and the rate on the payment', async () => {
    const b = await billable();
    const inv = await seedIssuedInvoice(db, { subscriptionId: b.subscriptionId, totalMinor: 1_172_000 });
    const made = await payEur(b, 10_000, '117.2', { allocations: [{ invoiceId: inv.invoiceId, amountMinor: 1_172_000 }] });
    expect(await invoiceStatus(inv.invoiceId)).toBe('paid');
    const res = await reverse(made.body.id);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: 'reversed', amountMinor: 1_172_000, eurMinor: 10_000, nbsRate: '117.2000', creditMinor: 0 });
    expect(await invoiceStatus(inv.invoiceId)).toBe('issued');
    expect(await row(made.body.id)).toMatchObject({ status: 'reversed', amount_minor: '1172000', eur_minor: '10000', nbs_rate: '117.2000' });
    const audit = (await db.execute<{ before: Record<string, unknown>; after: Record<string, unknown> }>(sql`SELECT before, after FROM audit_event WHERE action = 'payment.reverse'`)).rows;
    expect(audit).toHaveLength(1);
    expect(audit[0].after).toMatchObject({ amountMinor: 1_172_000, eurMinor: 10_000, nbsRate: '117.2000', invoicesReopened: [inv.invoiceId] });
    // The reversed payment no longer counts as credit for the client.
    const summary = await http().get(`/admin/v1/clients/${b.clientId}/billing-summary`).set('Authorization', `Bearer ${finance.token}`).expect(200);
    expect(summary.body.currencies).toEqual([{ currency: 'RSD', openMinor: 1_172_000, overdueMinor: 0, creditMinor: 0 }]);
  });

  it('the excess of a EUR cash payment is RSD credit that the operator can move to a later RSD invoice', async () => {
    const b = await billable();
    const first = await seedIssuedInvoice(db, { subscriptionId: b.subscriptionId, totalMinor: 100_000 });
    const s2 = await seedBillable(db, { periodEnd: new Date(Date.now() + 2 * DAY) });
    await db.execute(sql`UPDATE subscription SET client_id = ${b.clientId} WHERE id = ${s2.subscriptionId}`);
    const later = await seedIssuedInvoice(db, { subscriptionId: s2.subscriptionId, totalMinor: 30_000 });
    const made = await payEur(b, 10_000, '117.2', { allocations: [{ invoiceId: first.invoiceId, amountMinor: 100_000 }] });
    expect(made.body).toMatchObject({ amountMinor: 1_172_000, allocatedMinor: 100_000, creditMinor: 1_072_000 });
    const moved = await allocate(made.body.id, { invoiceId: later.invoiceId, amountMinor: 30_000 });
    expect(moved.status).toBe(201);
    expect(moved.body).toMatchObject({ creditMinor: 1_042_000, currency: 'RSD', eurMinor: 10_000, nbsRate: '117.2000' });
    expect(await invoiceStatus(later.invoiceId)).toBe('paid');
    const summary = await http().get(`/admin/v1/clients/${b.clientId}/billing-summary`).set('Authorization', `Bearer ${finance.token}`).expect(200);
    expect(summary.body.currencies).toEqual([{ currency: 'RSD', openMinor: 0, overdueMinor: 0, creditMinor: 1_042_000 }]);
  });

  describe('concurrency', () => {
    it('two EUR payments racing for the same invoice: one pays it, the other is over_allocation', async () => {
      for (let n = 0; n < 4; n++) {
        const b = await billable();
        const inv = await seedIssuedInvoice(db, { subscriptionId: b.subscriptionId, totalMinor: 962 });
        const alloc = { allocations: [{ invoiceId: inv.invoiceId, amountMinor: 962 }] };
        const [r1, r2] = await Promise.all([payEur(b, 15, '64.1', alloc), payEur(b, 15, '64.1', alloc)]);
        expect([r1.status, r2.status].sort()).toEqual([201, 409]);
        expect([r1, r2].find((r) => r.status === 409)!.body.code).toBe('over_allocation');
        expect(await invoiceStatus(inv.invoiceId)).toBe('paid');
        expect(await count(sql`SELECT count(*) AS n FROM payment_allocation WHERE invoice_id = ${inv.invoiceId}`)).toBe(1);
      }
    });

    it('two identical EUR payments without allocations create one; a different rate is a different payment', async () => {
      const b = await billable();
      const same = await Promise.all([payEur(b, 10_000, '117.2'), payEur(b, 10_000, '117.2')]);
      expect(same.map((r) => r.status).sort()).toEqual([201, 409]);
      expect(await rowsOf('payment')).toBe(1);
      expect((await payEur(b, 10_000, '117.3')).status).toBe(201);
    });

    it('a reversal racing a credit allocation of a EUR payment leaves no allocation on a reversed payment', async () => {
      for (let n = 0; n < 4; n++) {
        const b = await billable();
        const first = await seedIssuedInvoice(db, { subscriptionId: b.subscriptionId, totalMinor: 10_000 });
        const s2 = await seedBillable(db, { periodEnd: new Date(Date.now() + 2 * DAY) });
        await db.execute(sql`UPDATE subscription SET client_id = ${b.clientId} WHERE id = ${s2.subscriptionId}`);
        const later = await seedIssuedInvoice(db, { subscriptionId: s2.subscriptionId, totalMinor: 20_000 });
        const made = await payEur(b, 10_000, '117.2', { reference: `r${n}`, allocations: [{ invoiceId: first.invoiceId, amountMinor: 10_000 }] });
        const [a, r] = await Promise.all([allocate(made.body.id, { invoiceId: later.invoiceId, amountMinor: 20_000 }), reverse(made.body.id)]);
        expect(r.status).toBe(200);
        expect([201, 409]).toContain(a.status);
        expect((await row(made.body.id)).status).toBe('reversed');
        // Whichever won, the invoices must be consistent with the (reversed) payment: nothing counts as paid by it.
        expect(await invoiceStatus(first.invoiceId)).toBe('issued');
        expect(await invoiceStatus(later.invoiceId)).toBe('issued');
      }
    });
  });

  describe('bank import', () => {
    it('a EUR bank line is never allocated to an RSD invoice, and nothing in the post body converts it', async () => {
      const b = await billable();
      const inv = await seedIssuedInvoice(db, { subscriptionId: b.subscriptionId, totalMinor: 1_172_000 });
      const line = await seedBankImportLine(db, finance.op.id, { amountMinor: 10_000, currency: 'EUR', reference: inv.reference });
      const post = (body: object) =>
        http().post(`/admin/v1/bank-imports/${line.importId}/lines/${line.lineId}/post`).set('Authorization', `Bearer ${finance.token}`).send(body);
      const refused = await post({ clientId: b.clientId, eurMinor: 10_000, nbsRate: '117.2', allocations: [{ invoiceId: inv.invoiceId, amountMinor: 5_000 }] });
      expect([refused.status, refused.body.code]).toEqual([422, 'currency_mismatch']);
      expect(await rowsOf('payment')).toBe(0);
      expect((await db.execute<{ status: string }>(sql`SELECT status FROM bank_statement_line WHERE id = ${line.lineId}`)).rows[0].status).toBe('unmatched');
      expect(await invoiceStatus(inv.invoiceId)).toBe('issued');
      // Without allocations it stays what the bank said: EUR, no rate, no RSD amount.
      const bare = await post({ clientId: b.clientId, eurMinor: 10_000, nbsRate: '117.2', allocations: [] });
      expect(bare.status).toBe(201);
      expect(bare.body).toMatchObject({ currency: 'EUR', amountMinor: 10_000, eurMinor: null, nbsRate: null, allocatedMinor: 0 });
      // Its credit cannot be moved onto an RSD invoice either.
      const moved = await allocate(bare.body.id, { invoiceId: inv.invoiceId, amountMinor: 1_000 });
      expect([moved.status, moved.body.code]).toEqual([422, 'currency_mismatch']);
    });
  });
});
