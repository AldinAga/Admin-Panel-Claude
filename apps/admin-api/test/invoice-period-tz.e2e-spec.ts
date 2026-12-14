import { INestApplication } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import request from 'supertest';
import { addPeriodSql } from '../src/billing/invoice-issuer';
import { Db, withTransaction } from '../src/db/database.module';
import { createTestApp, loginToken, seedOperator } from './app-harness';
import { seedBillable } from './billing-fixtures';

// F3: period math follows the Belgrade calendar whatever the database session time zone is.
// Every expected value below is a literal worked out by hand, not computed with the code under test.
describe('invoice period arithmetic is independent of the session time zone', () => {
  let app: INestApplication;
  let db: Db;
  beforeAll(async () => {
    ({ app, db } = await createTestApp());
  });
  afterAll(async () => {
    await app.close();
  });

  // Belgrade midnight 1 March 2027 is 2027-02-28T23:00Z (CET). One month later is 1 April 00:00 CEST = 2027-03-31T22:00Z.
  const cases: Array<[string, string, string, string]> = [
    ['month from 1 March', '2027-02-28T23:00:00.000Z', 'month', '2027-03-31T22:00:00.000Z'],
    ['month from 1 December', '2026-11-30T23:00:00.000Z', 'month', '2026-12-31T23:00:00.000Z'],
    ['year from 1 March', '2027-02-28T23:00:00.000Z', 'year', '2028-02-29T23:00:00.000Z'],
    ['month across the October clock change', '2026-09-30T22:00:00.000Z', 'month', '2026-10-31T23:00:00.000Z'],
    // Spring-forward gap (review minor 9). The clocks go 02:00 -> 03:00 on the last Sunday of March, so 02:30 that day
    // does not exist. It is read with the winter offset (+01:00), which is the same instant 03:30 CEST shows: never an error,
    // never a shift into another day, and the same answer whatever the session zone.
    ['year landing in the March gap (02:30 on 2026-03-29)', '2025-03-29T01:30:00.000Z', 'year', '2026-03-29T01:30:00.000Z'],
    ['month landing in the March gap (02:30 on 2027-03-28)', '2027-02-28T01:30:00.000Z', 'month', '2027-03-28T01:30:00.000Z'],
    ['month landing on the first gap minute (02:00 on 2027-03-28)', '2027-02-28T01:00:00.000Z', 'month', '2027-03-28T01:00:00.000Z'],
    ['month landing just after the gap (03:00 on 2027-03-28)', '2027-02-28T02:00:00.000Z', 'month', '2027-03-28T01:00:00.000Z'],
  ];
  for (const zone of ['UTC', 'America/Los_Angeles', 'Europe/Belgrade']) {
    it.each(cases)(`${zone} session: %s`, async (_name, start, period, expected) => {
      const got = await withTransaction(db, async (tx) => {
        await tx.execute(sql.raw(`SET LOCAL TIME ZONE '${zone}'`));
        const { rows } = await tx.execute<{ pe: string }>(sql`
          SELECT to_char(${addPeriodSql(sql`${start}::timestamptz`, sql`${period}::text`)} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS pe`);
        return rows[0].pe;
      });
      expect(got).toBe(expected);
    });
  }

  it('a next invoice for a period that starts at Belgrade midnight on 1 March covers the whole of March', async () => {
    const fin = await seedOperator(db, { email: 'finance@example.rs', roles: ['finance'] });
    const token = await loginToken(app, fin);
    const b = await seedBillable(db, { periodEnd: new Date('2027-02-28T23:00:00.000Z') });
    const res = await request(app.getHttpServer())
      .post('/admin/v1/invoices')
      .set('Authorization', `Bearer ${token}`)
      .send({ subscriptionId: b.subscriptionId, mode: 'next' });
    expect(res.status).toBe(201);
    expect(res.body.periodStart).toBe('2027-02-28T23:00:00.000Z');
    expect(res.body.periodEnd).toBe('2027-03-31T22:00:00.000Z');
    expect(res.body.lines[0].description).toMatch(/01\.03\.2027–31\.03\.2027$/);
  });
});
