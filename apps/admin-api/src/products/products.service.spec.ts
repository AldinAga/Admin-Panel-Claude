import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { AuditService } from '../audit/audit.service';
import { Db } from '../db/database.module';
import * as schema from '../db/schema';
import { resetDb, setupTestDb } from '../../test/db-harness';
import { OperatorAuthGuard } from '../operators/operator-auth.guard';
import { routesMissingPermission, routesWithoutGuard } from '../operators/permissions';
import { ProductsController } from './products.controller';
import { ProductsService } from './products.service';

describe('ProductsController metadata', () => {
  it('has the operator guard and a permission on every route', () => {
    expect(routesWithoutGuard(ProductsController, OperatorAuthGuard)).toEqual([]);
    expect(routesMissingPermission(ProductsController)).toEqual([]);
    expect(Object.getOwnPropertyNames(ProductsController.prototype).filter((n) => n !== 'constructor')).toHaveLength(4);
  });
});

describe('ProductsService', () => {
  let pool: Pool;
  let db: Db;
  let service: ProductsService;
  const actor = { id: randomUUID(), ip: '10.0.0.1' };

  beforeAll(async () => {
    ({ pool, db } = await setupTestDb());
    service = new ProductsService(db, new AuditService());
  });
  afterAll(async () => {
    await pool.end();
  });
  beforeEach(async () => {
    await resetDb(db);
  });

  it('validation runs before the database: bad values never reach a CHECK constraint', async () => {
    // A DB CHECK violation would surface as a 500; the service must say 422 itself.
    for (const bad of [{ leaseDays: 0 }, { graceDays: -1 }, { deliveryKinds: [] }, { defaultExpiryMode: 'x' }]) {
      await expect(service.create({ key: 'hotel', name: 'H', ...bad }, actor)).rejects.toMatchObject({ status: 422 });
    }
    expect(await db.select().from(schema.product)).toHaveLength(0);
  });

  it('deduplicates and sorts delivery kinds so the audit diff is stable', async () => {
    const p = await service.create({ key: 'hotel', name: 'H', deliveryKinds: ['on_prem', 'hosted', 'on_prem'] }, actor);
    expect(p.deliveryKinds).toEqual(['hosted', 'on_prem']);
  });

  it('rolls the product back when the audit write fails', async () => {
    const failing = new AuditService();
    jest.spyOn(failing, 'record').mockRejectedValue(new Error('audit down'));
    await expect(new ProductsService(db, failing).create({ key: 'hotel', name: 'H' }, actor)).rejects.toThrow('audit down');
    expect(await db.select().from(schema.product)).toHaveLength(0);
  });
});
