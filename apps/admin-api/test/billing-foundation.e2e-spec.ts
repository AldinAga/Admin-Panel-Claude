import { INestApplication } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import request from 'supertest';
import { BILLING_CONFIG } from '../src/billing/billing-tokens';
import { BillingConfig } from '../src/config';
import { Db } from '../src/db/database.module';
import { createTestApp, loginToken, seedOperator } from './app-harness';
import { seedBankImportLine, seedBillable, seedIssuedInvoice, seedPayment } from './billing-fixtures';

// Foundation checks for phase 4: the fixtures work against the migrated schema, the harness controls
// billing settings, and the skeleton routes are guarded and answer 501 until their lane lands.
describe('billing foundation (e2e)', () => {
  let app: INestApplication;
  let db: Db;
  const http = () => request(app.getHttpServer());

  afterEach(async () => {
    await app.close();
  });

  async function boot(billing?: Partial<BillingConfig>) {
    ({ app, db } = await createTestApp([], { billing }));
  }

  it('fixtures insert valid rows under every CHECK constraint', async () => {
    await boot();
    const op = await seedOperator(db, { email: 'finance@example.rs', roles: ['finance'] });
    const b = await seedBillable(db);
    const inv = await seedIssuedInvoice(db, { subscriptionId: b.subscriptionId, totalMinor: 120_000 });
    const second = await seedIssuedInvoice(db, { subscriptionId: b.subscriptionId, totalMinor: 5, status: 'void' });
    expect(inv.number).toBe('9999-00001');
    expect(second.number).toBe('9999-00002');
    await seedPayment(db, { clientId: b.clientId, invoiceId: inv.invoiceId, amountMinor: 120_000 });
    await seedBankImportLine(db, op.id, { amountMinor: 120_000, reference: inv.reference });
    const { rows } = await db.execute<{ invoices: number; allocs: number; lines: number }>(
      sql`SELECT (SELECT count(*) FROM invoice)::int AS invoices, (SELECT count(*) FROM payment_allocation)::int AS allocs,
                 (SELECT count(*) FROM bank_statement_line)::int AS lines`,
    );
    expect(rows[0]).toEqual({ invoices: 2, allocs: 1, lines: 1 });
  });

  it('the harness gives routes the test seller and lets a test remove it', async () => {
    await boot();
    expect(app.get(BILLING_CONFIG).seller).not.toBeNull();
    await app.close();
    await boot({ seller: null, vatRateBp: 0, vatNote: 'x' });
    expect(app.get(BILLING_CONFIG)).toMatchObject({ seller: null, vatRateBp: 0 });
  });

  it('skeleton routes answer 501 to finance and 403 to read-only operators on writes', async () => {
    await boot();
    const finance = await seedOperator(db, { email: 'finance@example.rs', roles: ['finance'] });
    const readonly = await seedOperator(db, { email: 'ro@example.rs', roles: ['readonly'] });
    const fin = await loginToken(app, finance);
    const ro = await loginToken(app, readonly);
    const id = '00000000-0000-0000-0000-000000000001';

    const reads = ['invoices', `invoices/${id}`, 'payments', `payments/${id}`, 'bank-imports', `bank-imports/${id}/lines`, `clients/${id}/billing-summary`];
    for (const path of reads) {
      for (const token of [fin, ro]) {
        const res = await http().get(`/admin/v1/${path}`).set('Authorization', `Bearer ${token}`);
        expect([path, res.status, res.body.code]).toEqual([path, 501, 'not_implemented']);
      }
    }

    // TOTP-protected routes (void, reverse) are covered by their lanes; here only the plain writes.
    const writes = ['invoices', 'payments', 'bank-imports', `bank-imports/${id}/post-exact`, `bank-imports/${id}/lines/${id}/post`, `bank-imports/${id}/lines/${id}/ignore`, `invoices/${id}/retry-delivery`];
    for (const path of writes) {
      const forbidden = await http().post(`/admin/v1/${path}`).set('Authorization', `Bearer ${ro}`).send({});
      expect([path, forbidden.status]).toEqual([path, 403]);
      const skeleton = await http().post(`/admin/v1/${path}`).set('Authorization', `Bearer ${fin}`).send({});
      expect([path, skeleton.status, skeleton.body.code]).toEqual([path, 501, 'not_implemented']);
    }
  });
});
