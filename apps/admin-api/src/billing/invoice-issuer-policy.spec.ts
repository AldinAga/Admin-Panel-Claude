import { sql } from 'drizzle-orm';
import type { Pool } from 'pg';
import { AuditService } from '../audit/audit.service';
import { Db, withTransaction } from '../db/database.module';
import { parseBillingConfig } from '../config';
import { BILLING_ENV, seedBillable } from '../../test/billing-fixtures';
import { resetDb, setupTestDb } from '../../test/db-harness';
import { issueInvoice } from './invoice-issuer';
import { isValidReference97 } from './reference97';

const inDays = (n: number) => new Date(Date.now() + n * 86_400_000);

describe('invoice issuer policy (real PG)', () => {
  let pool: Pool;
  let db: Db;
  const cfg = (extra: NodeJS.ProcessEnv = {}) => parseBillingConfig({ ...BILLING_ENV, ...extra });

  beforeAll(async () => {
    ({ pool, db } = await setupTestDb());
  });
  afterAll(async () => {
    await pool.end();
  });
  beforeEach(async () => {
    await resetDb(db);
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    await db.execute(sql`DROP TRIGGER IF EXISTS p4_fail_invoice ON invoice`);
    await db.execute(sql`DROP FUNCTION IF EXISTS p4_fail_invoice()`);
  });

  const issue = (tx: Parameters<typeof issueInvoice>[0], subscriptionId: string, config = cfg()) =>
    issueInvoice(tx, { subscriptionId, mode: 'next' }, null, config);
  const numbers = async () =>
    (await db.execute<{ number: string }>(sql`SELECT number FROM invoice ORDER BY number`)).rows.map((r) => Number(r.number.split('-')[1]));
  const counter = async () => Number((await db.execute<{ last: number }>(sql`SELECT coalesce(max(last), 0) AS last FROM invoice_number_counter`)).rows[0].last);

  describe('numbering has no gap (owner rule)', () => {
    it('a failure after the number was claimed does not burn it, even when the caller catches it and carries on in the same transaction', async () => {
      const a = await seedBillable(db, { periodEnd: inDays(5) });
      const bad = await seedBillable(db, { periodEnd: inDays(5) });
      const c = await seedBillable(db, { periodEnd: inDays(5) });
      // The failure is JS-side, after the claim, the insert and the line: the transaction itself stays healthy.
      const original = AuditService.prototype.record;
      jest.spyOn(AuditService.prototype, 'record').mockImplementation(async function (this: AuditService, tx, event) {
        if (event.action === 'invoice.issue' && event.after && (event.after as { subscriptionId?: string }).subscriptionId === bad.subscriptionId) {
          throw new Error('audit down');
        }
        return original.call(this, tx, event);
      });

      await withTransaction(db, async (tx) => {
        await issue(tx, a.subscriptionId);
        await expect(issue(tx, bad.subscriptionId)).rejects.toThrow('audit down');
        await issue(tx, c.subscriptionId);
      });

      expect(await numbers()).toEqual([1, 2]);
      expect(await counter()).toBe(2);
      const subs = (await db.execute<{ subscription_id: string }>(sql`SELECT subscription_id FROM invoice`)).rows.map((r) => r.subscription_id);
      expect(subs.sort()).toEqual([a.subscriptionId, c.subscriptionId].sort());
    });

    it('concurrent issuers, some of which fail on the insert, commit one contiguous range', async () => {
      const subs = [];
      for (let i = 0; i < 10; i++) subs.push(await seedBillable(db, { periodEnd: inDays(5) }));
      const bad = [subs[1], subs[4], subs[7]].map((s) => `'${s.subscriptionId}'`).join(', ');
      await db.execute(
        sql.raw(`CREATE FUNCTION p4_fail_invoice() RETURNS trigger LANGUAGE plpgsql AS $fn$
          BEGIN
            IF NEW.subscription_id IN (${bad}) THEN RAISE EXCEPTION 'forced failure'; END IF;
            RETURN NEW;
          END $fn$`),
      );
      await db.execute(sql.raw(`CREATE TRIGGER p4_fail_invoice BEFORE INSERT ON invoice FOR EACH ROW EXECUTE FUNCTION p4_fail_invoice()`));

      const results = await Promise.allSettled(subs.map((s) => withTransaction(db, (tx) => issue(tx, s.subscriptionId))));
      expect(results.filter((r) => r.status === 'rejected')).toHaveLength(3);
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(7);
      expect(await numbers()).toEqual([1, 2, 3, 4, 5, 6, 7]);
      expect(await counter()).toBe(7);
    });
  });

  describe('an issued number cannot vanish or move', () => {
    it('refuses deleting an invoice and changing its number, but a void keeps working', async () => {
      const b = await seedBillable(db, { periodEnd: inDays(5) });
      const { id } = await withTransaction(db, (tx) => issue(tx, b.subscriptionId));
      // drizzle wraps the database error; the guard's own text is in the cause.
      const cause = (re: RegExp) => ({ cause: expect.objectContaining({ message: expect.stringMatching(re) }) });
      await expect(db.execute(sql`DELETE FROM invoice WHERE id = ${id}::uuid`)).rejects.toMatchObject(cause(/cannot be deleted/));
      await expect(db.execute(sql`UPDATE invoice SET number = '2026-99999' WHERE id = ${id}::uuid`)).rejects.toMatchObject(cause(/cannot be changed/));
      await db.execute(sql`UPDATE invoice SET status = 'void', voided_at = now(), void_reason = 'x' WHERE id = ${id}::uuid`);
      expect(await numbers()).toEqual([1]);
    });
  });

  describe('RSD only', () => {
    it('refuses an invoice for a EUR plan and does not use a number', async () => {
      const eur = await seedBillable(db, { currency: 'EUR', periodEnd: inDays(5) });
      await expect(withTransaction(db, (tx) => issue(tx, eur.subscriptionId))).rejects.toMatchObject({ code: 'currency_not_supported', status: 422 });
      expect(await counter()).toBe(0);
      const rsd = await seedBillable(db, { periodEnd: inDays(5) });
      await withTransaction(db, (tx) => issue(tx, rsd.subscriptionId));
      expect(await numbers()).toEqual([1]);
    });
  });

  describe('B16: SEF status needs SEF mode on and a buyer PIB', () => {
    it.each([
      ['on', '101010101', 'pending'],
      ['on', null, 'not_applicable'],
      ['off', '101010101', 'not_applicable'],
      ['off', null, 'not_applicable'],
    ] as const)('mode %s, buyer PIB %p -> %s', async (mode, pib, expected) => {
      const b = await seedBillable(db, { periodEnd: inDays(5), pib });
      const { id } = await withTransaction(db, (tx) => issue(tx, b.subscriptionId, cfg({ BILLING_SEF_MODE: mode })));
      const { rows } = await db.execute<{ sef_status: string }>(sql`SELECT sef_status FROM invoice WHERE id = ${id}::uuid`);
      expect(rows[0].sef_status).toBe(expected);
    });

    it('a blank PIB counts as none', async () => {
      const b = await seedBillable(db, { periodEnd: inDays(5), pib: '   ' });
      const { id } = await withTransaction(db, (tx) => issue(tx, b.subscriptionId, cfg({ BILLING_SEF_MODE: 'on' })));
      const { rows } = await db.execute<{ sef_status: string }>(sql`SELECT sef_status FROM invoice WHERE id = ${id}::uuid`);
      expect(rows[0].sef_status).toBe('not_applicable');
    });
  });

  describe('seller VAT status', () => {
    it('a non-payer invoice has VAT 0 and carries the configured note', async () => {
      const b = await seedBillable(db, { periodEnd: inDays(5), price: 1_000_000 });
      const config = cfg({ BILLING_SELLER_VAT_STATUS: 'non_payer', BILLING_VAT_NOTE: 'PDV nije obračunat, član 33 Zakona o PDV' });
      const { id } = await withTransaction(db, (tx) => issue(tx, b.subscriptionId, config));
      const { rows } = await db.execute<{ vat_rate_bp: number; vat_minor: string; vat_note: string; total_minor: string }>(
        sql`SELECT vat_rate_bp, vat_minor::text, vat_note, total_minor::text FROM invoice WHERE id = ${id}::uuid`,
      );
      expect(rows[0]).toEqual({ vat_rate_bp: 0, vat_minor: '0', vat_note: 'PDV nije obračunat, član 33 Zakona o PDV', total_minor: '1000000' });
    });

    it('a payer invoice charges 20 %', async () => {
      const b = await seedBillable(db, { periodEnd: inDays(5), price: 1_000_000 });
      const { id } = await withTransaction(db, (tx) => issue(tx, b.subscriptionId, cfg({ BILLING_SELLER_VAT_STATUS: 'payer' })));
      const { rows } = await db.execute<{ vat_minor: string }>(sql`SELECT vat_minor::text FROM invoice WHERE id = ${id}::uuid`);
      expect(rows[0].vat_minor).toBe('200000');
    });
  });

  describe('payment reference ties to the client', () => {
    it('is model 97 over the 6-digit client number and the invoice digits', async () => {
      const b = await seedBillable(db, { periodEnd: inDays(5) });
      const { id } = await withTransaction(db, (tx) => issue(tx, b.subscriptionId));
      const { rows } = await db.execute<{ reference: string; number: string; client_number: number }>(
        sql`SELECT i.reference, i.number, c.client_number FROM invoice i JOIN client c ON c.id = i.client_id WHERE i.id = ${id}::uuid`,
      );
      const { reference, number, client_number } = rows[0];
      expect(reference).toHaveLength(17);
      expect(reference.slice(2)).toBe(`${String(client_number).padStart(6, '0')}${number.replace('-', '')}`);
      expect(isValidReference97(reference)).toBe(true);
    });

    it('two invoices of one client share the client part and differ in the sequence; another client differs', async () => {
      const a = await seedBillable(db, { periodEnd: inDays(5) });
      const other = await seedBillable(db, { periodEnd: inDays(5) });
      // A second subscription of the same client, to another product (one live subscription per client and product).
      const prod2 = await db.execute<{ id: string }>(sql`INSERT INTO product (key, name) VALUES ('second', 'Drugi') RETURNING id`);
      const plan2 = await db.execute<{ id: string }>(
        sql`INSERT INTO plan (product_id, name, price_minor, currency, period) VALUES (${prod2.rows[0].id}::uuid, 'P', 1000, 'RSD', 'month') RETURNING id`,
      );
      const sub2 = await db.execute<{ id: string }>(sql`
        INSERT INTO subscription (client_id, product_id, plan_id, status, current_period_start, current_period_end)
        SELECT client_id, ${prod2.rows[0].id}::uuid, ${plan2.rows[0].id}::uuid, status, current_period_start, current_period_end
        FROM subscription WHERE id = ${a.subscriptionId}::uuid RETURNING id`);
      const ids = [];
      for (const s of [a.subscriptionId, sub2.rows[0].id, other.subscriptionId]) ids.push((await withTransaction(db, (tx) => issue(tx, s))).id);
      const { rows } = await db.execute<{ reference: string }>(sql`SELECT reference FROM invoice WHERE id = ANY(${`{${ids.join(',')}}`}::uuid[]) ORDER BY number`);
      const [r1, r2, r3] = rows.map((r) => r.reference);
      expect(r1.slice(2, 8)).toBe(r2.slice(2, 8));
      expect(r1.slice(2, 8)).not.toBe(r3.slice(2, 8));
      expect(new Set([r1, r2, r3]).size).toBe(3);
    });
  });

  describe('payment code', () => {
    it('is frozen into the seller snapshot at issue time', async () => {
      const b = await seedBillable(db, { periodEnd: inDays(5) });
      const first = await withTransaction(db, (tx) => issue(tx, b.subscriptionId));
      const b2 = await seedBillable(db, { periodEnd: inDays(5) });
      const second = await withTransaction(db, (tx) => issue(tx, b2.subscriptionId, cfg({ BILLING_PAYMENT_CODE: '121' })));
      const { rows } = await db.execute<{ id: string; code: string }>(sql`SELECT id, seller->>'paymentCode' AS code FROM invoice`);
      const code = (id: string) => rows.find((r) => r.id === id)!.code;
      expect(code(first.id)).toBe('221');
      expect(code(second.id)).toBe('121');
    });
  });
});
