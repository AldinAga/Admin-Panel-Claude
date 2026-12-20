import { INestApplication } from '@nestjs/common';
import { Db } from '../src/db/database.module';
import { createTestApp } from './app-harness';
import { seedBillable, seedIssuedInvoice } from './billing-fixtures';

// Regression for the CI flake "duplicate key ... invoice_number_key" in payment-concurrency: the fixture picked
// max()+1 without a lock, so two parallel seeds got the same 9999-NNNNN number. Not the real invoice counter.
describe('billing fixtures under concurrency (real PG)', () => {
  let app: INestApplication;
  let db: Db;
  beforeEach(async () => {
    ({ app, db } = await createTestApp());
  });
  afterEach(async () => {
    await app.close();
  });

  it('parallel seedIssuedInvoice calls get distinct numbers and references', async () => {
    const subs = [];
    for (let i = 0; i < 16; i++) subs.push(await seedBillable(db, {}));
    const seeded = await Promise.all(subs.map((s) => seedIssuedInvoice(db, { subscriptionId: s.subscriptionId, totalMinor: 100_000 })));
    expect(new Set(seeded.map((s) => s.number)).size).toBe(16);
    expect(new Set(seeded.map((s) => s.reference)).size).toBe(16);
  });
});
