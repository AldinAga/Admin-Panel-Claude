import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { Db } from '../src/db/database.module';
import * as schema from '../src/db/schema';
import { createTestApp, loginToken, seedOperator } from './app-harness';
import { resetDb } from './db-harness';

// Owner decision 2026-12-09: plans are priced in RSD only. The database CHECK still allows EUR.
describe('plans are RSD only (e2e)', () => {
  let app: INestApplication;
  let db: Db;
  let token: string;
  const http = () => request(app.getHttpServer());
  const auth = () => ({ Authorization: `Bearer ${token}` });

  beforeAll(async () => {
    ({ app, db } = await createTestApp());
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(async () => {
    await resetDb(db);
    token = await loginToken(app, await seedOperator(db, { email: 'owner@example.com', roles: ['owner'] }));
  });

  const body = (o: Record<string, unknown> = {}) => ({ name: 'Standard', modules: [], limits: {}, priceMinor: 500000, currency: 'RSD', period: 'month', ...o });

  async function product() {
    const [p] = await db.insert(schema.product).values({ key: 'hotel', name: 'Hotel' }).returning();
    return p;
  }

  it('creates an RSD plan and refuses EUR with 422', async () => {
    const p = await product();
    const url = `/admin/v1/products/${p.id}/plans`;
    await http().post(url).set(auth()).send(body()).expect(201);
    const res = await http().post(url).set(auth()).send(body({ currency: 'EUR' })).expect(422);
    expect(res.body.message ?? res.body.error ?? JSON.stringify(res.body)).toMatch(/currency/);
    const rows = await db.select().from(schema.plan);
    expect(rows.map((r) => r.currency)).toEqual(['RSD']);
  });

  it('refuses to move a plan to EUR, but a legacy EUR plan can still be edited without touching its currency', async () => {
    const p = await product();
    const [rsd] = await db.insert(schema.plan).values({ productId: p.id, name: 'A', priceMinor: 1, currency: 'RSD', period: 'month' }).returning();
    const [eur] = await db.insert(schema.plan).values({ productId: p.id, name: 'B', priceMinor: 1, currency: 'EUR', period: 'month' }).returning();
    const url = (id: string) => `/admin/v1/products/${p.id}/plans/${id}`;
    await http().patch(url(rsd.id)).set(auth()).send({ currency: 'EUR' }).expect(422);
    // Same value as stored: not a change.
    await http().patch(url(eur.id)).set(auth()).send({ currency: 'EUR', priceMinor: 2 }).expect(200);
    const back = await http().patch(url(eur.id)).set(auth()).send({ currency: 'RSD' }).expect(200);
    expect(back.body.currency).toBe('RSD');
  });
});
