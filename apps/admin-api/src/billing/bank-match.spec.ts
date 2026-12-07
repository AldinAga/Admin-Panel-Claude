import { sql } from 'drizzle-orm';
import { resetDb, setupTestDb, TestDb } from '../../test/db-harness';
import { seedBillable, seedIssuedInvoice } from '../../test/billing-fixtures';
import { normaliseReference, suggest } from './bank-match';

describe('normaliseReference', () => {
  it.each([
    ['97 12-2026-00042', '12202600042'],
    ['9712202600042', '12202600042'],
    ['12202600042', '12202600042'],
    [' 12 2026 00042 ', '12202600042'],
    // 97 as the control digits of an 11-digit reference is kept.
    ['97202600042', '97202600042'],
    ['', ''],
    ['abc', ''],
    ['12/2026', ''],
  ])('%j -> %j', (raw, expected) => expect(normaliseReference(raw)).toBe(expected));
});

describe('suggest', () => {
  let t: TestDb;
  beforeAll(async () => {
    t = await setupTestDb();
  });
  beforeEach(async () => {
    await resetDb(t.db);
  });
  afterAll(async () => {
    await t.pool.end();
  });

  it('flags an exact amount, suggests a smaller one without the flag, and ignores paid, void and other currencies', async () => {
    const b = await seedBillable(t.db);
    const open = await seedIssuedInvoice(t.db, { subscriptionId: b.subscriptionId, totalMinor: 100_000, reference: '12202600001' });
    const b2 = await seedBillable(t.db);
    const paid = await seedIssuedInvoice(t.db, { subscriptionId: b2.subscriptionId, totalMinor: 100_000, reference: '12202600002', status: 'paid' });
    const b3 = await seedBillable(t.db);
    const voided = await seedIssuedInvoice(t.db, { subscriptionId: b3.subscriptionId, totalMinor: 100_000, reference: '12202600003', status: 'void' });
    const b4 = await seedBillable(t.db, { currency: 'EUR' });
    const eur = await seedIssuedInvoice(t.db, { subscriptionId: b4.subscriptionId, totalMinor: 100_000, currency: 'EUR', reference: '12202600004' });
    expect([open.invoiceId, paid.invoiceId, voided.invoiceId, eur.invoiceId]).toHaveLength(4);

    const out = await t.db.transaction((tx) =>
      suggest(tx, [
        { reference: '97 12-2026-00001', currency: 'RSD', amountMinor: 100_000 },
        { reference: '12202600001', currency: 'RSD', amountMinor: 40_000 },
        { reference: '12202600002', currency: 'RSD', amountMinor: 100_000 },
        { reference: '12202600003', currency: 'RSD', amountMinor: 100_000 },
        { reference: '12202600004', currency: 'RSD', amountMinor: 100_000 },
        { reference: '12202600004', currency: 'EUR', amountMinor: 100_000 },
        { reference: '', currency: 'RSD', amountMinor: 100_000 },
      ]),
    );
    expect(out).toEqual([
      { invoiceId: open.invoiceId, matchExact: true },
      { invoiceId: open.invoiceId, matchExact: false },
      null,
      null,
      null,
      { invoiceId: eur.invoiceId, matchExact: true },
      null,
    ]);
  });

  it('measures exactness against the open amount after a posted partial payment', async () => {
    const b = await seedBillable(t.db);
    const inv = await seedIssuedInvoice(t.db, { subscriptionId: b.subscriptionId, totalMinor: 100_000, reference: '12202600009' });
    const op = await t.db.execute<{ id: string }>(sql`INSERT INTO operator (email, display_name, password_hash) VALUES ('x@example.rs', 'X', 'x') RETURNING id`);
    const pay = await t.db.execute<{ id: string }>(
      sql`INSERT INTO payment (client_id, amount_minor, currency, received_on, source, created_by)
          VALUES (${b.clientId}, 30000, 'RSD', current_date, 'manual', ${op.rows[0].id}) RETURNING id`,
    );
    await t.db.execute(sql`INSERT INTO payment_allocation (payment_id, invoice_id, amount_minor) VALUES (${pay.rows[0].id}, ${inv.invoiceId}, 30000)`);
    const [m] = await t.db.transaction((tx) => suggest(tx, [{ reference: '12202600009', currency: 'RSD', amountMinor: 70_000 }]));
    expect(m).toEqual({ invoiceId: inv.invoiceId, matchExact: true });
  });
});
