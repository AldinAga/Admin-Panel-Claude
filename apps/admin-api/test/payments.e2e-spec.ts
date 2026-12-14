import { join } from 'node:path';
import { INestApplication } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import request from 'supertest';
import { issueLicense } from '../src/licenses/license-issuer';
import { Db, Tx } from '../src/db/database.module';
import { createTestApp, loginToken, seedOperator, totpFor } from './app-harness';
import { Billable, seedBankImportLine, seedBillable, seedIssuedInvoice, seedPayment } from './billing-fixtures';
import { makeKeys, seedInstallation } from './license-fixtures';

const DAY = 86_400_000;
// The worker is another package whose tsconfig root is wider than this one, so a literal import would break this
// package's typecheck (TS6059). A computed require keeps the real worker code under test.
const { processOutboxBatch } = require(join(__dirname, '..', '..', 'admin-worker', 'src', 'process-outbox')) as {
  processOutboxBatch: (db: Db, issue: (tx: Tx, id: string) => Promise<unknown>, limit?: number) => Promise<{ processed: number; failed: number }>;
};
const actorStub = { id: '00000000-0000-4000-8000-000000000001', ip: '10.0.0.1' };

describe('payments (e2e)', () => {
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
  const today = async () => (await db.execute<{ d: string }>(sql`SELECT (now() AT TIME ZONE 'Europe/Belgrade')::date::text AS d`)).rows[0].d;
  const count = async (q: ReturnType<typeof sql>) => Number((await db.execute<{ n: string }>(q)).rows[0].n);
  const rowsOf = async (table: string) => count(sql`SELECT count(*) AS n FROM ${sql.raw(table)}`);
  const auditCount = (action: string) => count(sql`SELECT count(*) AS n FROM audit_event WHERE action = ${action}`);

  async function pay(w: Who, b: Billable, amountMinor: number, allocations: Array<{ invoiceId: string; amountMinor: number }>, extra: object = {}) {
    return http()
      .post('/admin/v1/payments')
      .set('Authorization', `Bearer ${w.token}`)
      .send({ clientId: b.clientId, amountMinor, currency: 'RSD', receivedOn: await today(), allocations, ...extra });
  }
  const sub = async (id: string) =>
    (await db.execute<{ status: string; same_as_invoice: boolean; start: Date; end: Date }>(
      sql`SELECT s.status, s.current_period_start AS start, s.current_period_end AS end,
                 coalesce(bool_and(s.current_period_end = i.period_end AND s.current_period_start = i.period_start), false) AS same_as_invoice
          FROM subscription s LEFT JOIN invoice i ON i.subscription_id = s.id WHERE s.id = ${id} GROUP BY s.id`,
    )).rows[0];
  const invoiceRow = async (id: string) =>
    (await db.execute<{ status: string; paid_at: Date | null }>(sql`SELECT status, paid_at FROM invoice WHERE id = ${id}`)).rows[0];

  it('a covering payment pays the invoice and extends the subscription through the shared write path', async () => {
    const b = await seedBillable(db, { status: 'past_due', periodEnd: new Date(Date.now() - 3 * DAY) });
    const inv = await seedIssuedInvoice(db, { subscriptionId: b.subscriptionId, totalMinor: 120_000 });
    const res = await pay(finance, b, 120_000, [{ invoiceId: inv.invoiceId, amountMinor: 120_000 }]).then((r) => r);
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      status: 'posted',
      source: 'manual',
      amountMinor: 120_000,
      allocatedMinor: 120_000,
      currency: 'RSD',
      periodElapsed: false,
      allocations: [{ invoiceId: inv.invoiceId, invoiceNumber: inv.number, amountMinor: 120_000 }],
    });
    expect((await invoiceRow(inv.invoiceId)).status).toBe('paid');
    expect((await invoiceRow(inv.invoiceId)).paid_at).not.toBeNull();
    const s = await sub(b.subscriptionId);
    expect(s.status).toBe('active');
    expect(s.same_as_invoice).toBe(true);
    expect(await auditCount('payment.post')).toBe(1);
    expect(await auditCount('subscription.extend')).toBe(1);
    expect(await count(sql`SELECT count(*) AS n FROM subscription_change WHERE subscription_id = ${b.subscriptionId} AND kind = 'updated'`)).toBe(1);
    expect(await rowsOf('outbox_event')).toBe(1);
    const ext = (await db.execute<{ actor_id: string; before: { status: string }; after: { status: string } }>(
      sql`SELECT actor_id, before, after FROM audit_event WHERE action = 'subscription.extend'`)).rows[0];
    expect(ext.actor_id).toBe(finance.op.id);
    expect([ext.before.status, ext.after.status]).toEqual(['past_due', 'active']);
  });

  it('Review Focus 3: the outbox reissues the licence with a later valid_until', async () => {
    const { keys, cleanup } = await makeKeys(db);
    try {
      await keys.rotate(actorStub);
      const b = await seedBillable(db, { periodEnd: new Date(Date.now() + 5 * DAY) });
      const installationId = await seedInstallation(db, b.subscriptionId);
      await db.transaction((tx) => issueLicense(tx, installationId, keys));
      const inv = await seedIssuedInvoice(db, { subscriptionId: b.subscriptionId, totalMinor: 50_000 });
      expect((await pay(finance, b, 50_000, [{ invoiceId: inv.invoiceId, amountMinor: 50_000 }])).status).toBe(201);
      expect(await rowsOf('outbox_event')).toBe(1);

      const result = await processOutboxBatch(db, (tx, id) => issueLicense(tx, id, keys));
      expect(result).toEqual({ processed: 1, failed: 0 });
      const lic = (await db.execute<{ revision: number; valid_until: Date | string }>(
        sql`SELECT revision, valid_until FROM license WHERE installation_id = ${installationId} ORDER BY revision`)).rows;
      expect(lic.map((l) => l.revision)).toEqual([1, 2]);
      expect(new Date(lic[1].valid_until).getTime()).toBeGreaterThan(new Date(lic[0].valid_until).getTime());
    } finally {
      await cleanup();
    }
  });

  it('F7: a paid invoice that does not move the period (cancelled subscription) leaves an extend_skipped audit row', async () => {
    const b = await seedBillable(db, { status: 'cancelled', periodEnd: new Date(Date.now() + 2 * DAY) });
    const inv = await seedIssuedInvoice(db, { subscriptionId: b.subscriptionId, totalMinor: 100_000 });
    expect((await pay(finance, b, 100_000, [{ invoiceId: inv.invoiceId, amountMinor: 100_000 }])).status).toBe(201);
    expect((await invoiceRow(inv.invoiceId)).status).toBe('paid');
    expect(await auditCount('subscription.extend')).toBe(0);
    expect(await auditCount('subscription.extend_skipped')).toBe(1);
    const row = (await db.execute<{ entity_id: string; after: { invoiceId: string; status: string } }>(
      sql`SELECT entity_id, after FROM audit_event WHERE action = 'subscription.extend_skipped'`)).rows[0];
    expect(row.entity_id).toBe(b.subscriptionId);
    expect(row.after).toMatchObject({ invoiceId: inv.invoiceId, status: 'cancelled' });
  });

  it('a partial payment leaves the invoice open and the period alone; the second payment completes and extends once', async () => {
    const b = await seedBillable(db, { periodEnd: new Date(Date.now() + 2 * DAY) });
    const inv = await seedIssuedInvoice(db, { subscriptionId: b.subscriptionId, totalMinor: 100_000 });
    const before = await sub(b.subscriptionId);
    expect((await pay(finance, b, 40_000, [{ invoiceId: inv.invoiceId, amountMinor: 40_000 }])).status).toBe(201);
    expect((await invoiceRow(inv.invoiceId)).status).toBe('issued');
    expect((await sub(b.subscriptionId)).end).toEqual(before.end);
    expect(await auditCount('subscription.extend')).toBe(0);
    expect(await rowsOf('outbox_event')).toBe(0);

    const list = await http().get(`/admin/v1/payments?clientId=${b.clientId}`).set('Authorization', `Bearer ${finance.token}`).expect(200);
    expect(list.body.items).toHaveLength(1);

    expect((await pay(finance, b, 60_000, [{ invoiceId: inv.invoiceId, amountMinor: 60_000 }])).status).toBe(201);
    expect((await invoiceRow(inv.invoiceId)).status).toBe('paid');
    expect((await sub(b.subscriptionId)).same_as_invoice).toBe(true);
    expect(await auditCount('subscription.extend')).toBe(1);
    expect(await rowsOf('outbox_event')).toBe(1);
  });

  it('over-allocation answers 409 and writes nothing, with other billing rows present', async () => {
    const b = await seedBillable(db);
    const other = await seedBillable(db);
    const inv = await seedIssuedInvoice(db, { subscriptionId: b.subscriptionId, totalMinor: 100_000 });
    const otherInv = await seedIssuedInvoice(db, { subscriptionId: other.subscriptionId, totalMinor: 70_000 });
    await seedPayment(db, { clientId: other.clientId, invoiceId: otherInv.invoiceId, amountMinor: 10_000 });
    const before = [await rowsOf('payment'), await rowsOf('payment_allocation'), await rowsOf('audit_event'), await rowsOf('outbox_event')];
    expect(before[0]).toBe(1);

    const res = await pay(finance, b, 200_000, [{ invoiceId: inv.invoiceId, amountMinor: 100_001 }]);
    expect([res.status, res.body.code]).toEqual([409, 'over_allocation']);
    const sum = await pay(finance, b, 50_000, [{ invoiceId: inv.invoiceId, amountMinor: 60_000 }]);
    expect([sum.status, sum.body.code]).toEqual([409, 'over_allocation']);
    expect([await rowsOf('payment'), await rowsOf('payment_allocation'), await rowsOf('audit_event'), await rowsOf('outbox_event')]).toEqual(before);

    // An already paid invoice has open amount 0.
    const third = await seedBillable(db);
    await db.execute(sql`UPDATE subscription SET client_id = ${b.clientId} WHERE id = ${third.subscriptionId}`);
    const paid = await seedIssuedInvoice(db, { subscriptionId: third.subscriptionId, totalMinor: 5_000, status: 'paid' });
    const again = await pay(finance, b, 5_000, [{ invoiceId: paid.invoiceId, amountMinor: 5_000 }]);
    expect([again.status, again.body.code]).toEqual([409, 'over_allocation']);
  });

  it('rejects another client, another currency and a void invoice, each with its own code', async () => {
    const b = await seedBillable(db);
    const stranger = await seedBillable(db);
    const eur = await seedBillable(db, { currency: 'EUR' });
    const inv = await seedIssuedInvoice(db, { subscriptionId: b.subscriptionId, totalMinor: 100_000 });
    const eurInv = await seedIssuedInvoice(db, { subscriptionId: eur.subscriptionId, totalMinor: 100_000, currency: 'EUR' });
    const voided = await seedIssuedInvoice(db, { subscriptionId: b.subscriptionId, totalMinor: 100_000, status: 'void' });
    const before = await rowsOf('payment');

    const mismatch = await pay(finance, stranger, 100_000, [{ invoiceId: inv.invoiceId, amountMinor: 100_000 }]);
    expect([mismatch.status, mismatch.body.code]).toEqual([422, 'client_mismatch']);
    const currency = await pay(finance, eur, 100_000, [{ invoiceId: eurInv.invoiceId, amountMinor: 100_000 }]);
    expect([currency.status, currency.body.code]).toEqual([422, 'currency_mismatch']);
    const notOpen = await pay(finance, b, 100_000, [{ invoiceId: voided.invoiceId, amountMinor: 100_000 }]);
    expect([notOpen.status, notOpen.body.code]).toEqual([422, 'invoice_not_open']);
    const ghost = await pay(finance, b, 1, [{ invoiceId: '00000000-0000-4000-8000-0000000000aa', amountMinor: 1 }]);
    expect([ghost.status, ghost.body.code]).toEqual([404, 'invoice_not_found']);
    const noClient = await pay(finance, { ...b, clientId: '00000000-0000-4000-8000-0000000000bb' }, 1, []);
    expect([noClient.status, noClient.body.code]).toEqual([404, 'client_not_found']);
    expect(await rowsOf('payment')).toBe(before);
  });

  it('validates the body: future date, bad amounts, duplicate invoices and unknown fields are refused', async () => {
    const b = await seedBillable(db);
    const inv = await seedIssuedInvoice(db, { subscriptionId: b.subscriptionId, totalMinor: 100_000 });
    const a = { invoiceId: inv.invoiceId, amountMinor: 10 };
    const bad: Array<[string, object]> = [
      ['future date', { receivedOn: '2999-01-01' }],
      ['not a date', { receivedOn: '2026-02-31' }],
      ['zero amount', { amountMinor: 0 }],
      ['fractional amount', { amountMinor: 1.5 }],
      ['unknown currency', { currency: 'USD' }],
      ['duplicate allocation', { allocations: [a, a] }],
      ['non-positive allocation', { allocations: [{ ...a, amountMinor: 0 }] }],
      ['unknown field', { status: 'reversed' }],
    ];
    for (const [name, patch] of bad) {
      const res = await pay(finance, b, 1_000, [a], patch);
      expect([name, res.status]).toEqual([name, 422]);
    }
    expect(bad).toHaveLength(8);
    expect(await rowsOf('payment')).toBe(0);
  });

  it('a bank line dated in the future is refused like a manual payment, and the line stays open', async () => {
    const b = await seedBillable(db);
    const inv = await seedIssuedInvoice(db, { subscriptionId: b.subscriptionId, totalMinor: 100_000 });
    const line = await seedBankImportLine(db, finance.op.id, { amountMinor: 100_000, reference: inv.reference });
    await db.execute(sql`UPDATE bank_statement_line SET booked_on = booked_on + 2 WHERE id = ${line.lineId}`);
    const res = await http()
      .post(`/admin/v1/bank-imports/${line.importId}/lines/${line.lineId}/post`)
      .set('Authorization', `Bearer ${finance.token}`)
      .send({ clientId: b.clientId, allocations: [{ invoiceId: inv.invoiceId, amountMinor: 100_000 }] });
    expect(res.status).toBe(422);
    expect(await rowsOf('payment')).toBe(0);
    expect(await count(sql`SELECT count(*) AS n FROM bank_statement_line WHERE id = ${line.lineId} AND status = 'unmatched'`)).toBe(1);
    expect((await invoiceRow(inv.invoiceId)).status).toBe('issued');
  });

  it('a cancelled subscription: the invoice is paid, the subscription is untouched', async () => {
    const b = await seedBillable(db, { status: 'cancelled', periodEnd: new Date(Date.now() - 10 * DAY) });
    const inv = await seedIssuedInvoice(db, { subscriptionId: b.subscriptionId, totalMinor: 100_000 });
    const before = await sub(b.subscriptionId);
    expect((await pay(finance, b, 100_000, [{ invoiceId: inv.invoiceId, amountMinor: 100_000 }])).status).toBe(201);
    expect((await invoiceRow(inv.invoiceId)).status).toBe('paid');
    const after = await sub(b.subscriptionId);
    expect([after.status, after.end]).toEqual(['cancelled', before.end]);
    expect(await auditCount('subscription.extend')).toBe(0);
    expect(await rowsOf('outbox_event')).toBe(0);
  });

  it('an invoice for an older period than the current one is paid without moving the period back', async () => {
    const b = await seedBillable(db, { periodEnd: new Date(Date.now() + 2 * DAY) });
    const inv = await seedIssuedInvoice(db, { subscriptionId: b.subscriptionId, totalMinor: 100_000 });
    await db.execute(sql`UPDATE subscription SET current_period_end = current_period_end + interval '3 months' WHERE id = ${b.subscriptionId}`);
    const before = await sub(b.subscriptionId);
    expect((await pay(finance, b, 100_000, [{ invoiceId: inv.invoiceId, amountMinor: 100_000 }])).status).toBe(201);
    expect((await invoiceRow(inv.invoiceId)).status).toBe('paid');
    expect((await sub(b.subscriptionId)).end).toEqual(before.end);
    expect(await auditCount('subscription.extend')).toBe(0);
    expect(await rowsOf('outbox_event')).toBe(0);
  });

  it('B28: a payment after the invoiced period has passed pays the invoice but leaves the subscription lapsed and says so', async () => {
    const b = await seedBillable(db, { status: 'suspended', periodEnd: new Date(Date.now() - 90 * DAY) });
    const inv = await seedIssuedInvoice(db, { subscriptionId: b.subscriptionId, totalMinor: 100_000 });
    const res = await pay(finance, b, 100_000, [{ invoiceId: inv.invoiceId, amountMinor: 100_000 }]);
    expect(res.status).toBe(201);
    expect(res.body.periodElapsed).toBe(true);
    const s = await sub(b.subscriptionId);
    expect([s.status, s.same_as_invoice]).toEqual(['suspended', true]);
  });

  it('an unallocated payment is credit on the client', async () => {
    const b = await seedBillable(db);
    const res = await pay(finance, b, 77_000, []);
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ allocatedMinor: 0, allocations: [], periodElapsed: false });
    const summary = await http().get(`/admin/v1/clients/${b.clientId}/billing-summary`).set('Authorization', `Bearer ${finance.token}`).expect(200);
    expect(summary.body.currencies).toEqual([{ currency: 'RSD', openMinor: 0, overdueMinor: 0, creditMinor: 77_000 }]);
  });

  describe('F6: duplicate unallocated manual payment', () => {
    it('refuses the same client, amount, currency, date and reference within a minute, with 409 and nothing written', async () => {
      const b = await seedBillable(db);
      expect((await pay(finance, b, 50_000, [], { reference: 'KES-1' })).status).toBe(201);
      const res = await pay(finance, b, 50_000, [], { reference: 'KES-1' });
      expect([res.status, res.body.code]).toEqual([409, 'duplicate_payment']);
      expect(await rowsOf('payment')).toBe(1);
      expect(await auditCount('payment.post')).toBe(1);
    });

    it('lets a different amount or reference through, and a reversed twin does not block a repost', async () => {
      const b = await seedBillable(db);
      const first = await pay(finance, b, 50_000, [], { reference: 'KES-1' });
      expect((await pay(finance, b, 50_001, [], { reference: 'KES-1' })).status).toBe(201);
      expect((await pay(finance, b, 50_000, [], { reference: 'KES-2' })).status).toBe(201);
      await http().post(`/admin/v1/payments/${first.body.id}/reverse`).set('Authorization', `Bearer ${finance.token}`)
        .set('X-TOTP', await totpFor(finance.op.totpSecret)).send({ reason: 'Greška' }).expect(200);
      expect((await pay(finance, b, 50_000, [], { reference: 'KES-1' })).status).toBe(201);
    });

    it('two simultaneous identical requests create exactly one payment', async () => {
      const b = await seedBillable(db);
      const res = await Promise.all([pay(finance, b, 50_000, [], { reference: 'KES-1' }), pay(finance, b, 50_000, [], { reference: 'KES-1' })]);
      expect(res.map((r) => r.status).sort()).toEqual([201, 409]);
      expect(await rowsOf('payment')).toBe(1);
    });

    it('force: true records a deliberate identical payment and the audit says it was forced', async () => {
      const b = await seedBillable(db);
      expect((await pay(finance, b, 50_000, [], { reference: 'KES-1' })).status).toBe(201);
      const res = await pay(finance, b, 50_000, [], { reference: 'KES-1', force: true });
      expect(res.status).toBe(201);
      expect(await rowsOf('payment')).toBe(2);
      const forced = (await db.execute<{ after: { forced?: boolean } }>(sql`SELECT after FROM audit_event WHERE action = 'payment.post' AND entity_id = ${res.body.id}`)).rows;
      expect(forced[0].after.forced).toBe(true);
      const plain = (await db.execute<{ after: { forced?: boolean } }>(sql`SELECT after FROM audit_event WHERE action = 'payment.post' AND entity_id <> ${res.body.id}`)).rows;
      expect(plain[0].after.forced).toBeUndefined();
    });

    it('force must be a boolean', async () => {
      const b = await seedBillable(db);
      const res = await pay(finance, b, 50_000, [], { force: 'yes' });
      expect([res.status, res.body.code]).toEqual([422, 'validation_error']);
    });

    it('an older identical payment (over a minute) is a new payment', async () => {
      const b = await seedBillable(db);
      expect((await pay(finance, b, 50_000, [], { reference: 'KES-1' })).status).toBe(201);
      await db.execute(sql`UPDATE payment SET created_at = created_at - interval '2 minutes'`);
      expect((await pay(finance, b, 50_000, [], { reference: 'KES-1' })).status).toBe(201);
    });
  });

  describe('reverse', () => {
    const reverse =async (w: Who, id: string, withTotp = true, body: object = { reason: 'Pogrešan iznos' }) => {
      const r = http().post(`/admin/v1/payments/${id}/reverse`).set('Authorization', `Bearer ${w.token}`);
      if (withTotp) r.set('X-TOTP', await totpFor(w.op.totpSecret));
      return r.send(body);
    };

    it('reopens the invoice, keeps the subscription period, frees the bank line, and cannot run twice', async () => {
      const b = await seedBillable(db, { status: 'past_due', periodEnd: new Date(Date.now() - 3 * DAY) });
      const inv = await seedIssuedInvoice(db, { subscriptionId: b.subscriptionId, totalMinor: 100_000 });
      const line = await seedBankImportLine(db, finance.op.id, { amountMinor: 100_000, reference: inv.reference });
      const posted = await http()
        .post(`/admin/v1/bank-imports/${line.importId}/lines/${line.lineId}/post`)
        .set('Authorization', `Bearer ${finance.token}`)
        .send({ clientId: b.clientId, allocations: [{ invoiceId: inv.invoiceId, amountMinor: 100_000 }] });
      expect(posted.status).toBe(201);
      const extended = await sub(b.subscriptionId);
      expect(extended.status).toBe('active');
      const outboxBefore = await rowsOf('outbox_event');

      const res = await reverse(finance, posted.body.id);
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ status: 'reversed', reverseReason: 'Pogrešan iznos' });
      const inv2 = await invoiceRow(inv.invoiceId);
      expect([inv2.status, inv2.paid_at]).toEqual(['issued', null]);
      const after = await sub(b.subscriptionId);
      expect([after.status, after.end]).toEqual(['active', extended.end]);
      expect(await rowsOf('outbox_event')).toBe(outboxBefore);
      expect(await count(sql`SELECT count(*) AS n FROM bank_statement_line WHERE id = ${line.lineId} AND status = 'unmatched'`)).toBe(1);
      const audit = (await db.execute<{ after: { note: string } }>(sql`SELECT after FROM audit_event WHERE action = 'payment.reverse'`)).rows;
      expect(audit).toHaveLength(1);
      expect(audit[0].after.note).toBe('period not rolled back');

      const again = await reverse(finance, posted.body.id);
      expect([again.status, again.body.code]).toEqual([409, 'payment_reversed']);

      // The line can be posted again after the reversal.
      const second = await http()
        .post(`/admin/v1/bank-imports/${line.importId}/lines/${line.lineId}/post`)
        .set('Authorization', `Bearer ${finance.token}`)
        .send({ clientId: b.clientId, allocations: [] });
      expect(second.status).toBe(201);
    });

    it('a payment that only partly covered an invoice leaves it issued; another payment still keeps it paid', async () => {
      const b = await seedBillable(db, { periodEnd: new Date(Date.now() + 2 * DAY) });
      const inv = await seedIssuedInvoice(db, { subscriptionId: b.subscriptionId, totalMinor: 100_000 });
      const p1 = await pay(finance, b, 60_000, [{ invoiceId: inv.invoiceId, amountMinor: 60_000 }]);
      const p2 = await pay(finance, b, 40_000, [{ invoiceId: inv.invoiceId, amountMinor: 40_000 }]);
      expect((await invoiceRow(inv.invoiceId)).status).toBe('paid');
      expect((await reverse(finance, p1.body.id)).status).toBe(200);
      expect((await invoiceRow(inv.invoiceId)).status).toBe('issued');
      expect(p2.status).toBe(201);
    });

    it('needs a fresh TOTP and a reason; unknown payment is 404', async () => {
      const b = await seedBillable(db);
      const p = await pay(finance, b, 5_000, []);
      const noTotp = await reverse(finance, p.body.id, false);
      expect([noTotp.status, noTotp.body.code]).toEqual([401, 'totp_required']);
      const noReason = await reverse(finance, p.body.id, true, {});
      expect(noReason.status).toBe(422);
      const ghost = await reverse(finance, '00000000-0000-4000-8000-0000000000cc');
      expect([ghost.status, ghost.body.code]).toEqual([404, 'payment_not_found']);
      expect(await count(sql`SELECT count(*) AS n FROM payment WHERE status = 'posted'`)).toBe(1);
    });
  });

  describe('bank lines', () => {
    it('amount, currency and date come from the line, whatever the body says', async () => {
      const b = await seedBillable(db);
      const inv = await seedIssuedInvoice(db, { subscriptionId: b.subscriptionId, totalMinor: 90_000 });
      const line = await seedBankImportLine(db, finance.op.id, { amountMinor: 90_000, reference: inv.reference, status: 'suggested', suggestedInvoiceId: inv.invoiceId });
      await db.execute(sql`UPDATE bank_statement_line SET booked_on = '2026-11-30' WHERE id = ${line.lineId}`);
      const res = await http()
        .post(`/admin/v1/bank-imports/${line.importId}/lines/${line.lineId}/post`)
        .set('Authorization', `Bearer ${finance.token}`)
        .send({ clientId: b.clientId, amountMinor: 5, currency: 'EUR', receivedOn: '2020-01-01', allocations: [{ invoiceId: inv.invoiceId, amountMinor: 90_000 }] });
      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({ source: 'bank_import', bankLineId: line.lineId, amountMinor: 90_000, currency: 'RSD', receivedOn: '2026-11-30', reference: inv.reference });
      expect(await count(sql`SELECT count(*) AS n FROM bank_statement_line WHERE id = ${line.lineId} AND status = 'posted'`)).toBe(1);
    });

    it.each(['ignored', 'duplicate', 'posted'] as const)('a %s line cannot be posted', async (status) => {
      const b = await seedBillable(db);
      const line = await seedBankImportLine(db, finance.op.id, { amountMinor: 1_000, reference: '1', status });
      const res = await http()
        .post(`/admin/v1/bank-imports/${line.importId}/lines/${line.lineId}/post`)
        .set('Authorization', `Bearer ${finance.token}`)
        .send({ clientId: b.clientId, allocations: [] });
      expect([res.status, res.body.code]).toEqual([409, 'line_not_open']);
      expect(await rowsOf('payment')).toBe(0);
    });

    it('a line posted through another import id is not found', async () => {
      const b = await seedBillable(db);
      const line = await seedBankImportLine(db, finance.op.id, { amountMinor: 1_000, reference: '1' });
      const other = await seedBankImportLine(db, finance.op.id, { amountMinor: 1_000, reference: '2' });
      const res = await http()
        .post(`/admin/v1/bank-imports/${other.importId}/lines/${line.lineId}/post`)
        .set('Authorization', `Bearer ${finance.token}`)
        .send({ clientId: b.clientId, allocations: [] });
      expect([res.status, res.body.code]).toEqual([409, 'line_not_open']);
      expect(await count(sql`SELECT count(*) AS n FROM bank_statement_line WHERE id = ${line.lineId} AND status = 'unmatched'`)).toBe(1);
    });

    it('a failed post rolls the line claim back', async () => {
      const b = await seedBillable(db);
      const inv = await seedIssuedInvoice(db, { subscriptionId: b.subscriptionId, totalMinor: 1_000 });
      const line = await seedBankImportLine(db, finance.op.id, { amountMinor: 5_000, reference: inv.reference });
      const res = await http()
        .post(`/admin/v1/bank-imports/${line.importId}/lines/${line.lineId}/post`)
        .set('Authorization', `Bearer ${finance.token}`)
        .send({ clientId: b.clientId, allocations: [{ invoiceId: inv.invoiceId, amountMinor: 5_000 }] });
      expect([res.status, res.body.code]).toEqual([409, 'over_allocation']);
      expect(await count(sql`SELECT count(*) AS n FROM bank_statement_line WHERE id = ${line.lineId} AND status = 'unmatched'`)).toBe(1);
    });

    it('post-exact posts only exact suggestions; one voided invoice fails alone', async () => {
      const b1 = await seedBillable(db, { periodEnd: new Date(Date.now() + 2 * DAY) });
      const b2 = await seedBillable(db, { periodEnd: new Date(Date.now() + 2 * DAY) });
      const b3 = await seedBillable(db, { periodEnd: new Date(Date.now() + 2 * DAY) });
      const i1 = await seedIssuedInvoice(db, { subscriptionId: b1.subscriptionId, totalMinor: 10_000 });
      const i2 = await seedIssuedInvoice(db, { subscriptionId: b2.subscriptionId, totalMinor: 20_000 });
      const i3 = await seedIssuedInvoice(db, { subscriptionId: b3.subscriptionId, totalMinor: 30_000 });
      const l1 = await seedBankImportLine(db, finance.op.id, { amountMinor: 10_000, reference: i1.reference, status: 'suggested', suggestedInvoiceId: i1.invoiceId, matchExact: true });
      const extra = async (no: number, amount: number, invoiceId: string | null, exact: boolean, status: string) =>
        (await db.execute<{ id: string }>(
          sql`INSERT INTO bank_statement_line (import_id, line_no, booked_on, amount_minor, currency, reference, fingerprint, status, suggested_invoice_id, match_exact)
              VALUES (${l1.importId}, ${no}, (now() AT TIME ZONE 'Europe/Belgrade')::date, ${amount}, 'RSD', 'r', gen_random_uuid()::text, ${status}, ${invoiceId}, ${exact}) RETURNING id`,
        )).rows[0].id;
      const l2 = await extra(2, 20_000, i2.invoiceId, true, 'suggested');
      const l3 = await extra(3, 30_000, i3.invoiceId, true, 'suggested');
      const partial = await extra(4, 5_000, i2.invoiceId, false, 'suggested');
      const unmatched = await extra(5, 7_000, null, false, 'unmatched');
      await db.execute(sql`UPDATE invoice SET status = 'void', voided_at = now(), void_reason = 'test' WHERE id = ${i3.invoiceId}`);

      const res = await http().post(`/admin/v1/bank-imports/${l1.importId}/post-exact`).set('Authorization', `Bearer ${finance.token}`);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ posted: 2, failed: [{ lineId: l3, code: 'invoice_not_open' }], next: null });
      const statuses = Object.fromEntries(
        (await db.execute<{ id: string; status: string }>(sql`SELECT id, status FROM bank_statement_line WHERE import_id = ${l1.importId}`)).rows.map((r) => [r.id, r.status]),
      );
      expect(statuses).toEqual({ [l1.lineId]: 'posted', [l2]: 'posted', [l3]: 'suggested', [partial]: 'suggested', [unmatched]: 'unmatched' });
      expect(await rowsOf('payment')).toBe(2);
      expect((await invoiceRow(i1.invoiceId)).status).toBe('paid');
      expect((await invoiceRow(i2.invoiceId)).status).toBe('paid');
    });
  });

  describe('post-exact cap per call', () => {
    it('more than 500 exact lines: a call handles the first 500 and says where to continue, `after` handles the rest', async () => {
      const b = await seedBillable(db);
      const inv = await seedIssuedInvoice(db, { subscriptionId: b.subscriptionId, totalMinor: 10_000 });
      const first = await seedBankImportLine(db, finance.op.id, { amountMinor: 10_000, reference: inv.reference, status: 'suggested', suggestedInvoiceId: inv.invoiceId, matchExact: true });
      await db.execute(sql`INSERT INTO bank_statement_line (import_id, line_no, booked_on, amount_minor, currency, reference, fingerprint, status, suggested_invoice_id, match_exact)
        SELECT ${first.importId}, n + 1, (now() AT TIME ZONE 'Europe/Belgrade')::date, 10000, 'RSD', 'r', gen_random_uuid()::text, 'suggested', ${inv.invoiceId}, true
        FROM generate_series(1, 500) AS n`);
      const url = `/admin/v1/bank-imports/${first.importId}/post-exact`;
      const one = await http().post(url).set('Authorization', `Bearer ${finance.token}`);
      expect(one.status).toBe(200);
      expect(one.body.posted + one.body.failed.length).toBe(500);
      expect(one.body.next).toBe(await count(sql`SELECT max(line_no) AS n FROM (SELECT line_no FROM bank_statement_line WHERE import_id = ${first.importId} ORDER BY line_no LIMIT 500) t`));
      const two = await http().post(`${url}?after=${one.body.next}`).set('Authorization', `Bearer ${finance.token}`);
      expect(two.status).toBe(200);
      expect(two.body.next).toBeNull();
      expect(two.body.posted + two.body.failed.length).toBe(1);
      expect((await http().post(`${url}?after=abc`).set('Authorization', `Bearer ${finance.token}`)).status).toBe(400);
    });

    it('exactly 500 exact lines is still accepted', async () => {
      const b = await seedBillable(db);
      const inv = await seedIssuedInvoice(db, { subscriptionId: b.subscriptionId, totalMinor: 10_000 });
      const first = await seedBankImportLine(db, finance.op.id, { amountMinor: 10_000, reference: inv.reference, status: 'suggested', suggestedInvoiceId: inv.invoiceId, matchExact: true });
      await db.execute(sql`INSERT INTO bank_statement_line (import_id, line_no, booked_on, amount_minor, currency, reference, fingerprint, status, suggested_invoice_id, match_exact)
        SELECT ${first.importId}, n + 1, (now() AT TIME ZONE 'Europe/Belgrade')::date, 10000, 'RSD', 'r', gen_random_uuid()::text, 'suggested', ${inv.invoiceId}, true
        FROM generate_series(1, 499) AS n`);
      const res = await http().post(`/admin/v1/bank-imports/${first.importId}/post-exact`).set('Authorization', `Bearer ${finance.token}`);
      expect(res.status).toBe(200);
      expect(res.body.next).toBeNull();
      expect(res.body.posted).toBe(1); // the invoice is paid by the first line; the other 499 fail alone
      expect(res.body.failed).toHaveLength(499);
    });
  });

  describe('post-exact amount check (F10)', () => {
    it('refuses a line whose flag went stale: the open amount is larger than the line now', async () => {
      const b = await seedBillable(db, { periodEnd: new Date(Date.now() + 2 * DAY) });
      const inv = await seedIssuedInvoice(db, { subscriptionId: b.subscriptionId, totalMinor: 10_000 });
      const earlier = await seedPayment(db, { clientId: b.clientId, invoiceId: inv.invoiceId, amountMinor: 4_000 });
      // Open amount was 6 000 when the import flagged the line as exact ...
      const line = await seedBankImportLine(db, finance.op.id, { amountMinor: 6_000, reference: inv.reference, status: 'suggested', suggestedInvoiceId: inv.invoiceId, matchExact: true });
      // ... and the 4 000 payment is reversed afterwards, so the line no longer pays the invoice in full.
      await db.execute(sql`UPDATE payment SET status = 'reversed', reversed_at = now(), reverse_reason = 'test' WHERE id = ${earlier.paymentId}`);
      const res = await http().post(`/admin/v1/bank-imports/${line.importId}/post-exact`).set('Authorization', `Bearer ${finance.token}`);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ posted: 0, failed: [{ lineId: line.lineId, code: 'amount_mismatch' }], next: null });
      expect(await rowsOf('payment')).toBe(1);
      expect(await count(sql`SELECT count(*) AS n FROM bank_statement_line WHERE id = ${line.lineId} AND status = 'suggested'`)).toBe(1);
    });
  });

  describe('reads', () => {
    it('lists and pages payments, filters by client, and 404s an unknown id', async () => {
      const b = await seedBillable(db);
      const other = await seedBillable(db);
      for (let n = 1; n <= 3; n++) expect((await pay(finance, b, n * 1_000, [])).status).toBe(201);
      expect((await pay(finance, other, 9_000, [])).status).toBe(201);
      const auth = { Authorization: `Bearer ${finance.token}` };
      const p1 = await http().get(`/admin/v1/payments?clientId=${b.clientId}&limit=2`).set(auth).expect(200);
      expect(p1.body.items).toHaveLength(2);
      expect(p1.body.nextCursor).not.toBeNull();
      const p2 = await http().get(`/admin/v1/payments?clientId=${b.clientId}&limit=2&cursor=${p1.body.nextCursor}`).set(auth).expect(200);
      expect(p2.body.items).toHaveLength(1);
      expect(p2.body.nextCursor).toBeNull();
      const seen = [...p1.body.items, ...p2.body.items].map((p: { amountMinor: number }) => p.amountMinor).sort();
      expect(seen).toEqual([1_000, 2_000, 3_000]);
      const all = await http().get('/admin/v1/payments').set(auth).expect(200);
      expect(all.body.items).toHaveLength(4);
      const one = await http().get(`/admin/v1/payments/${p1.body.items[0].id}`).set(auth).expect(200);
      expect(one.body.id).toBe(p1.body.items[0].id);
      const ghost = await http().get('/admin/v1/payments/00000000-0000-4000-8000-0000000000dd').set(auth);
      expect([ghost.status, ghost.body.code]).toEqual([404, 'payment_not_found']);
      const junk = await http().get('/admin/v1/payments/not-a-uuid').set(auth);
      expect([junk.status, junk.body.code]).toEqual([404, 'payment_not_found']);
      expect((await http().get('/admin/v1/payments?status=weird').set(auth)).status).toBe(400);
      expect((await http().get('/admin/v1/payments?status=reversed').set(auth).expect(200)).body.items).toHaveLength(0);
    });
  });

  // Review Focus 7. Seeded operators, billing data present, and the same calls succeed for finance.
  describe('permissions', () => {
    it.each(['sales', 'support', 'readonly'])('%s gets 403 on every write route here and can read where allowed', async (role) => {
      const w = await who(role);
      const b = await seedBillable(db);
      const inv = await seedIssuedInvoice(db, { subscriptionId: b.subscriptionId, totalMinor: 10_000 });
      const made = await pay(finance, b, 1_000, []);
      expect(made.status).toBe(201);
      const line = await seedBankImportLine(db, finance.op.id, { amountMinor: 10_000, reference: inv.reference });
      const before = [await rowsOf('payment'), await rowsOf('audit_event')];
      const totp = await totpFor(w.op.totpSecret);
      const calls = [
        () => http().post('/admin/v1/payments').send({ clientId: b.clientId, amountMinor: 1, currency: 'RSD', receivedOn: '2026-01-01', allocations: [] }),
        () => http().post(`/admin/v1/payments/${made.body.id}/reverse`).set('X-TOTP', totp).send({ reason: 'x' }),
        () => http().post(`/admin/v1/bank-imports/${line.importId}/lines/${line.lineId}/post`).send({ clientId: b.clientId, allocations: [] }),
        () => http().post(`/admin/v1/bank-imports/${line.importId}/post-exact`),
      ];
      let checked = 0;
      for (const call of calls) {
        const res = await call().set('Authorization', `Bearer ${w.token}`);
        expect([res.status, res.body.code]).toEqual([403, 'forbidden']);
        checked++;
      }
      expect(checked).toBe(4);
      expect([await rowsOf('payment'), await rowsOf('audit_event')]).toEqual(before);
      const read = await http().get('/admin/v1/payments').set('Authorization', `Bearer ${w.token}`);
      expect(read.status).toBe(200);
      expect(read.body.items).toHaveLength(1);
    });
  });
});
