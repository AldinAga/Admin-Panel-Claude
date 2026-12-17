import { sql } from 'drizzle-orm';
import { resetDb, setupTestDb, TestDb } from '../../test/db-harness';
import { seedBillable, seedIssuedInvoice } from '../../test/billing-fixtures';
import { normaliseReference, suggest } from './bank-match';
import { reference97 } from './reference97';

const [REF1, REF2, REF3, REF4, REF9] = ['202600001', '202600002', '202600003', '202600004', '202600009'].map(reference97);
// Control digits 05: a bank export that stores the reference as a number prints 10 digits.
const REF_ZERO = reference97('202600051');

describe('normaliseReference', () => {
  it.each([
    ['97 32-2026-00042', '32202600042'],
    ['97 32-202600042', '32202600042'],
    ['9732202600042', '32202600042'],
    ['32202600042', '32202600042'],
    [' 32 2026 00042 ', '32202600042'],
    // 97 as the control digits of an 11-digit reference is kept.
    ['97202600042', '97202600042'],
    ['', ''],
    // A bank export that stored the field as a number lost the zero of control digits 02-09.
    ['5202600051', '05202600051'],
    ['9705202600051', '05202600051'],
    ['97 5202600051', '05202600051'],
    ['2202600052', '02202600052'],
    ['9202600082', '09202600082'],
    // No padding without a valid model 97 control, so nothing is invented.
    ['4202600051', '4202600051'], // padded 04202600051 has a wrong control
    ['5202600052', '5202600052'], // wrong control for the base
    ['202600051', '202600051'], // 9-digit base alone stays unmatched
    ['2026000422', '2026000422'], // 10 digits that pad to a non-reference
    ['97 4202600051', '974202600051'], // 12 digits with no valid padded reference are left alone
    // Client-based 17-digit references (control 08, 05): same rules with 16 digits, or 18 with the model.
    ['08000007202600006', '08000007202600006'],
    ['97 08-000007202600006', '08000007202600006'],
    ['8000007202600006', '08000007202600006'],
    ['978000007202600006', '08000007202600006'],
    ['5000007202600007', '05000007202600007'],
    ['4000007202600007', '4000007202600007'], // padded control 04 is wrong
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
    const open = await seedIssuedInvoice(t.db, { subscriptionId: b.subscriptionId, totalMinor: 100_000, reference: REF1 });
    const b2 = await seedBillable(t.db);
    const paid = await seedIssuedInvoice(t.db, { subscriptionId: b2.subscriptionId, totalMinor: 100_000, reference: REF2, status: 'paid' });
    const b3 = await seedBillable(t.db);
    const voided = await seedIssuedInvoice(t.db, { subscriptionId: b3.subscriptionId, totalMinor: 100_000, reference: REF3, status: 'void' });
    const b4 = await seedBillable(t.db, { currency: 'EUR' });
    const eur = await seedIssuedInvoice(t.db, { subscriptionId: b4.subscriptionId, totalMinor: 100_000, currency: 'EUR', reference: REF4 });
    expect([open.invoiceId, paid.invoiceId, voided.invoiceId, eur.invoiceId]).toHaveLength(4);

    const out = await t.db.transaction((tx) =>
      suggest(tx, [
        { reference: '97 ' + REF1.slice(0, 2) + '-' + REF1.slice(2), currency: 'RSD', amountMinor: 100_000 },
        { reference: REF1, currency: 'RSD', amountMinor: 40_000 },
        { reference: REF2, currency: 'RSD', amountMinor: 100_000 },
        { reference: REF3, currency: 'RSD', amountMinor: 100_000 },
        { reference: REF4, currency: 'RSD', amountMinor: 100_000 },
        { reference: REF4, currency: 'EUR', amountMinor: 100_000 },
        { reference: '', currency: 'RSD', amountMinor: 100_000 },
        // A EUR line is never matched to an RSD invoice, whatever the reference says (EUR cash is entered by hand).
        { reference: REF1, currency: 'EUR', amountMinor: 100_000 },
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
      null,
    ]);
  });

  it('matches a reference whose leading zero was lost, and never a different invoice', async () => {
    const b = await seedBillable(t.db);
    const zero = await seedIssuedInvoice(t.db, { subscriptionId: b.subscriptionId, totalMinor: 100_000, reference: REF_ZERO });
    const b2 = await seedBillable(t.db);
    const other = await seedIssuedInvoice(t.db, { subscriptionId: b2.subscriptionId, totalMinor: 100_000, reference: REF1 });
    expect(REF_ZERO).toBe('05202600051');
    const lost = REF_ZERO.slice(1);
    const out = await t.db.transaction((tx) =>
      suggest(tx, [
        { reference: lost, currency: 'RSD', amountMinor: 100_000 },
        { reference: `97 ${lost}`, currency: 'RSD', amountMinor: 100_000 },
        { reference: `9705-202600051`, currency: 'RSD', amountMinor: 100_000 },
        { reference: '4202600051', currency: 'RSD', amountMinor: 100_000 },
        { reference: REF1.slice(1), currency: 'RSD', amountMinor: 100_000 },
        { reference: '202600051', currency: 'RSD', amountMinor: 100_000 },
      ]),
    );
    expect(out).toEqual([
      { invoiceId: zero.invoiceId, matchExact: true },
      { invoiceId: zero.invoiceId, matchExact: true },
      { invoiceId: zero.invoiceId, matchExact: true },
      null,
      null,
      null,
    ]);
    expect(other.invoiceId).toBeTruthy();
  });

  it('measures exactness against the open amount after a posted partial payment', async () => {
    const b = await seedBillable(t.db);
    const inv = await seedIssuedInvoice(t.db, { subscriptionId: b.subscriptionId, totalMinor: 100_000, reference: REF9 });
    const op = await t.db.execute<{ id: string }>(sql`INSERT INTO operator (email, display_name, password_hash) VALUES ('x@example.rs', 'X', 'x') RETURNING id`);
    const pay = await t.db.execute<{ id: string }>(
      sql`INSERT INTO payment (client_id, amount_minor, currency, received_on, source, created_by)
          VALUES (${b.clientId}, 30000, 'RSD', current_date, 'manual', ${op.rows[0].id}) RETURNING id`,
    );
    await t.db.execute(sql`INSERT INTO payment_allocation (payment_id, invoice_id, amount_minor) VALUES (${pay.rows[0].id}, ${inv.invoiceId}, 30000)`);
    const [m] = await t.db.transaction((tx) => suggest(tx, [{ reference: REF9, currency: 'RSD', amountMinor: 70_000 }]));
    expect(m).toEqual({ invoiceId: inv.invoiceId, matchExact: true });
  });
});
