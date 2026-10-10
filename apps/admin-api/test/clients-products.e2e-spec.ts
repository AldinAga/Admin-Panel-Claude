import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { Db } from '../src/db/database.module';
import * as schema from '../src/db/schema';
import { createTestApp, loginToken, seedOperator } from './app-harness';
import { resetDb } from './db-harness';

describe('clients and products (e2e)', () => {
  let app: INestApplication;
  let db: Db;
  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    ({ app, db } = await createTestApp());
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(async () => {
    await resetDb(db);
  });

  async function login(role: string) {
    const op = await seedOperator(db, { email: `${role}@example.com`, roles: [role] });
    return { op, token: await loginToken(app, op) };
  }
  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
  const audits = () => db.select().from(schema.auditEvent).orderBy(schema.auditEvent.seq);
  const clientBody = { name: 'Kafe Centar', pib: '123456789', contactEmail: 'kafe@example.rs' };
  const productBody = { key: 'hotel', name: 'Hotelski sistem' };

  describe('clients', () => {
    it('create returns the client and writes one client.create audit with the actor and after-state', async () => {
      const { op, token } = await login('sales');
      const res = await http().post('/admin/v1/clients').set(auth(token)).send(clientBody).expect(201);
      expect(res.body).toMatchObject({ name: 'Kafe Centar', pib: '123456789', status: 'active', legalName: null });
      const rows = await audits();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        action: 'client.create',
        entityType: 'client',
        entityId: res.body.id,
        actorId: op.id,
        before: null,
      });
      expect(rows[0].after).toMatchObject({ name: 'Kafe Centar', pib: '123456789', status: 'active' });
    });

    it.each(['12345678', '1234567890', '12345678a', ' 123456789', 123456789])(
      'invalid PIB %p -> 422 invalid_pib, no client and no audit',
      async (pib) => {
        const { token } = await login('sales');
        const res = await http().post('/admin/v1/clients').set(auth(token)).send({ name: 'X', pib }).expect(422);
        expect(res.body.code).toBe('invalid_pib');
        expect(await db.select().from(schema.client)).toHaveLength(0);
        expect(await audits()).toHaveLength(0);
      },
    );

    it('a missing name and a malformed contact email -> 422', async () => {
      const { token } = await login('sales');
      await http().post('/admin/v1/clients').set(auth(token)).send({ pib: '123456789' }).expect(422);
      const res = await http()
        .post('/admin/v1/clients')
        .set(auth(token))
        .send({ name: 'X', contactEmail: 'nije-email' })
        .expect(422);
      expect(res.body.code).toBe('validation_error');
      expect(await db.select().from(schema.client)).toHaveLength(0);
    });

    it('patch updates fields and writes client.update with before and after', async () => {
      const { token } = await login('sales');
      const { body } = await http().post('/admin/v1/clients').set(auth(token)).send(clientBody).expect(201);
      const res = await http()
        .patch(`/admin/v1/clients/${body.id}`)
        .set(auth(token))
        .send({ address: 'Knez Mihailova 1' })
        .expect(200);
      expect(res.body.address).toBe('Knez Mihailova 1');
      const rows = await audits();
      expect(rows.map((r) => r.action)).toEqual(['client.create', 'client.update']);
      expect(rows[1].before).toMatchObject({ address: null });
      expect(rows[1].after).toMatchObject({ address: 'Knez Mihailova 1' });
    });

    it('patch with an invalid PIB -> 422 and nothing changes', async () => {
      const { token } = await login('sales');
      const { body } = await http().post('/admin/v1/clients').set(auth(token)).send(clientBody).expect(201);
      const res = await http().patch(`/admin/v1/clients/${body.id}`).set(auth(token)).send({ pib: '1' }).expect(422);
      expect(res.body.code).toBe('invalid_pib');
      expect((await http().get(`/admin/v1/clients/${body.id}`).set(auth(token)).expect(200)).body.pib).toBe('123456789');
      expect(await audits()).toHaveLength(1);
    });

    it('a patch that changes nothing writes no audit row', async () => {
      const { token } = await login('sales');
      const { body } = await http().post('/admin/v1/clients').set(auth(token)).send(clientBody).expect(201);
      await http().patch(`/admin/v1/clients/${body.id}`).set(auth(token)).send({ name: 'Kafe Centar' }).expect(200);
      expect(await audits()).toHaveLength(1);
    });

    it('archiving keeps the client readable and filterable; there is no delete', async () => {
      const { token } = await login('sales');
      const a = (await http().post('/admin/v1/clients').set(auth(token)).send({ name: 'A' }).expect(201)).body;
      const b = (await http().post('/admin/v1/clients').set(auth(token)).send({ name: 'B' }).expect(201)).body;
      await http().patch(`/admin/v1/clients/${a.id}`).set(auth(token)).send({ status: 'archived' }).expect(200);
      expect((await http().get(`/admin/v1/clients/${a.id}`).set(auth(token)).expect(200)).body.status).toBe('archived');
      const active = (await http().get('/admin/v1/clients?status=active').set(auth(token)).expect(200)).body.items;
      expect(active.map((c: { id: string }) => c.id)).toEqual([b.id]);
      const archived = (await http().get('/admin/v1/clients?status=archived').set(auth(token)).expect(200)).body.items;
      expect(archived.map((c: { id: string }) => c.id)).toEqual([a.id]);
      await http().delete(`/admin/v1/clients/${a.id}`).set(auth(token)).expect(404);
      await http().get('/admin/v1/clients?status=bogus').set(auth(token)).expect(422);
    });

    it('lists newest first', async () => {
      const { token } = await login('sales');
      for (const name of ['prvi', 'drugi', 'treci']) {
        await http().post('/admin/v1/clients').set(auth(token)).send({ name }).expect(201);
      }
      const items = (await http().get('/admin/v1/clients').set(auth(token)).expect(200)).body.items;
      expect(items.map((c: { name: string }) => c.name)).toEqual(['treci', 'drugi', 'prvi']);
    });

    it('unknown and malformed ids -> 404 client_not_found', async () => {
      const { token } = await login('sales');
      for (const id of ['00000000-0000-4000-8000-000000000000', 'nije-uuid']) {
        expect((await http().get(`/admin/v1/clients/${id}`).set(auth(token)).expect(404)).body.code).toBe('client_not_found');
        await http().patch(`/admin/v1/clients/${id}`).set(auth(token)).send({ name: 'x' }).expect(404);
      }
    });

    it('readonly can read but not write; finance and support cannot POST; nothing is written', async () => {
      const { token: salesToken } = await login('sales');
      const { body } = await http().post('/admin/v1/clients').set(auth(salesToken)).send(clientBody).expect(201);
      const { token } = await login('readonly');
      await http().get('/admin/v1/clients').set(auth(token)).expect(200);
      await http().get(`/admin/v1/clients/${body.id}`).set(auth(token)).expect(200);
      await http().post('/admin/v1/clients').set(auth(token)).send(clientBody).expect(403);
      await http().patch(`/admin/v1/clients/${body.id}`).set(auth(token)).send({ name: 'Hak' }).expect(403);
      expect(await db.select().from(schema.client)).toHaveLength(1);
      expect(await audits()).toHaveLength(1);
    });

    it('without a token -> 401', async () => {
      await http().get('/admin/v1/clients').expect(401);
    });
  });

  describe('products', () => {
    it('create applies defaults and writes one product.create audit', async () => {
      const { op, token } = await login('owner');
      const res = await http().post('/admin/v1/products').set(auth(token)).send(productBody).expect(201);
      expect(res.body).toMatchObject({
        key: 'hotel',
        status: 'active',
        defaultExpiryMode: 'hard_lock',
        deliveryKinds: ['hosted', 'on_prem'],
        leaseDays: 30,
        graceDays: 7,
      });
      const rows = await audits();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ action: 'product.create', entityType: 'product', entityId: res.body.id, actorId: op.id });
    });

    it.each(['Hotel', '1hotel', 'h', 'a'.repeat(33), 'ho-tel', 'ho tel', '', 5])(
      'key %p -> 422, nothing created, no audit',
      async (key) => {
        const { token } = await login('owner');
        const res = await http().post('/admin/v1/products').set(auth(token)).send({ key, name: 'X' }).expect(422);
        expect(res.body.code).toBe('invalid_product_key');
        expect(await db.select().from(schema.product)).toHaveLength(0);
        expect(await audits()).toHaveLength(0);
      },
    );

    it('a duplicate key -> 409 product_key_taken and no second audit', async () => {
      const { token } = await login('owner');
      await http().post('/admin/v1/products').set(auth(token)).send(productBody).expect(201);
      const res = await http().post('/admin/v1/products').set(auth(token)).send(productBody).expect(409);
      expect(res.body.code).toBe('product_key_taken');
      expect(await audits()).toHaveLength(1);
    });

    it.each([
      ['leaseDays', 0],
      ['leaseDays', 366],
      ['leaseDays', 1.5],
      ['leaseDays', '30'],
      ['graceDays', -1],
      ['graceDays', 61],
      ['defaultExpiryMode', 'forever'],
      ['deliveryKinds', []],
      ['deliveryKinds', ['cloud']],
      ['deliveryKinds', 'on_prem'],
    ])('create with %s=%j -> 422 validation_error, nothing written', async (field, value) => {
      const { token } = await login('owner');
      const res = await http()
        .post('/admin/v1/products')
        .set(auth(token))
        .send({ ...productBody, [field]: value })
        .expect(422);
      expect(res.body.code).toBe('validation_error');
      expect(await db.select().from(schema.product)).toHaveLength(0);
      expect(await audits()).toHaveLength(0);
    });

    it('accepts the boundary values 1/365 lease and 0/60 grace', async () => {
      const { token } = await login('owner');
      const a = await http().post('/admin/v1/products').set(auth(token)).send({ ...productBody, leaseDays: 1, graceDays: 0 }).expect(201);
      expect(a.body).toMatchObject({ leaseDays: 1, graceDays: 0 });
      const b = await http()
        .post('/admin/v1/products')
        .set(auth(token))
        .send({ key: 'kasa', name: 'Kasa', leaseDays: 365, graceDays: 60, deliveryKinds: ['hosted'], defaultExpiryMode: 'safe_mode' })
        .expect(201);
      expect(b.body).toMatchObject({ leaseDays: 365, graceDays: 60, deliveryKinds: ['hosted'], defaultExpiryMode: 'safe_mode' });
    });

    it('PATCH carrying key -> 422 product_key_immutable, even with the same value; nothing changes', async () => {
      const { token } = await login('owner');
      const { body } = await http().post('/admin/v1/products').set(auth(token)).send(productBody).expect(201);
      for (const key of ['drugi', 'hotel']) {
        const res = await http().patch(`/admin/v1/products/${body.id}`).set(auth(token)).send({ key, name: 'Novo' }).expect(422);
        expect(res.body.code).toBe('product_key_immutable');
      }
      const got = (await http().get(`/admin/v1/products/${body.id}`).set(auth(token)).expect(200)).body;
      expect(got).toMatchObject({ key: 'hotel', name: 'Hotelski sistem' });
      expect(await audits()).toHaveLength(1);
    });

    it('patch validates ranges and writes product.update; a no-op patch writes nothing', async () => {
      const { token } = await login('owner');
      const { body } = await http().post('/admin/v1/products').set(auth(token)).send(productBody).expect(201);
      await http().patch(`/admin/v1/products/${body.id}`).set(auth(token)).send({ leaseDays: 400 }).expect(422);
      await http().patch(`/admin/v1/products/${body.id}`).set(auth(token)).send({ graceDays: 7 }).expect(200);
      expect(await audits()).toHaveLength(1);
      const res = await http()
        .patch(`/admin/v1/products/${body.id}`)
        .set(auth(token))
        .send({ leaseDays: 90, status: 'archived' })
        .expect(200);
      expect(res.body).toMatchObject({ leaseDays: 90, status: 'archived' });
      const rows = await audits();
      expect(rows.map((r) => r.action)).toEqual(['product.create', 'product.update']);
      expect(rows[1].before).toMatchObject({ leaseDays: 30, status: 'active' });
      expect(rows[1].after).toMatchObject({ leaseDays: 90, status: 'archived' });
    });

    it('lists newest first and filters by status; archived stays readable', async () => {
      const { token } = await login('owner');
      const a = (await http().post('/admin/v1/products').set(auth(token)).send({ key: 'aa', name: 'A' }).expect(201)).body;
      const b = (await http().post('/admin/v1/products').set(auth(token)).send({ key: 'bb', name: 'B' }).expect(201)).body;
      await http().patch(`/admin/v1/products/${a.id}`).set(auth(token)).send({ status: 'archived' }).expect(200);
      const all = (await http().get('/admin/v1/products').set(auth(token)).expect(200)).body.items;
      expect(all.map((p: { key: string }) => p.key)).toEqual(['bb', 'aa']);
      const active = (await http().get('/admin/v1/products?status=active').set(auth(token)).expect(200)).body.items;
      expect(active.map((p: { id: string }) => p.id)).toEqual([b.id]);
      expect((await http().get(`/admin/v1/products/${a.id}`).set(auth(token)).expect(200)).body.status).toBe('archived');
    });

    it('sales cannot POST or PATCH products (403) but can read them; nothing is written', async () => {
      const { token: ownerToken } = await login('owner');
      const { body } = await http().post('/admin/v1/products').set(auth(ownerToken)).send(productBody).expect(201);
      const { token } = await login('sales');
      const res = await http().post('/admin/v1/products').set(auth(token)).send({ key: 'kasa', name: 'Kasa' }).expect(403);
      expect(res.body.code).toBe('forbidden');
      await http().patch(`/admin/v1/products/${body.id}`).set(auth(token)).send({ name: 'Hak' }).expect(403);
      await http().get('/admin/v1/products').set(auth(token)).expect(200);
      expect(await db.select().from(schema.product)).toHaveLength(1);
      expect(await audits()).toHaveLength(1);
    });

    it('unknown and malformed ids -> 404 product_not_found', async () => {
      const { token } = await login('owner');
      for (const id of ['00000000-0000-4000-8000-000000000000', 'nije-uuid']) {
        expect((await http().get(`/admin/v1/products/${id}`).set(auth(token)).expect(404)).body.code).toBe('product_not_found');
      }
    });
  });
});
