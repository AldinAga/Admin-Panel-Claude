import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { AuditService } from '../audit/audit.service';
import { Db } from '../db/database.module';
import * as schema from '../db/schema';
import { resetDb, setupTestDb } from '../../test/db-harness';
import { OperatorAuthGuard } from '../operators/operator-auth.guard';
import { routesMissingPermission, routesWithoutGuard } from '../operators/permissions';
import { ClientsController } from './clients.controller';
import { ClientsService } from './clients.service';

describe('ClientsController metadata', () => {
  it('has the operator guard and a permission on every route', () => {
    expect(routesWithoutGuard(ClientsController, OperatorAuthGuard)).toEqual([]);
    expect(routesMissingPermission(ClientsController)).toEqual([]);
    // A controller with no routes would pass the two checks above vacuously.
    expect(Object.getOwnPropertyNames(ClientsController.prototype).filter((n) => n !== 'constructor')).toHaveLength(4);
  });
});

describe('ClientsService', () => {
  let pool: Pool;
  let db: Db;
  let audit: AuditService;
  let service: ClientsService;
  const actor = { id: randomUUID(), ip: '10.0.0.1' };

  beforeAll(async () => {
    ({ pool, db } = await setupTestDb());
    audit = new AuditService();
    service = new ClientsService(db, audit);
  });
  afterAll(async () => {
    await pool.end();
  });
  beforeEach(async () => {
    await resetDb(db);
  });

  it('audit snapshots carry exactly the allow-listed fields, not the row', async () => {
    const c = await service.create({ name: 'Kafe', pib: '123456789' }, actor);
    const [row] = await db.select().from(schema.auditEvent);
    expect(Object.keys(row.after as object).sort()).toEqual(
      ['address', 'contactEmail', 'legalName', 'name', 'notes', 'pib', 'registrationNumber', 'sefId', 'status'].sort(),
    );
    expect(row.ip).toBe('10.0.0.1');
    expect(row.entityId).toBe(c.id);
  });

  it('rolls the client back when the audit write fails (same transaction)', async () => {
    const failing = new AuditService();
    jest.spyOn(failing, 'record').mockRejectedValue(new Error('audit down'));
    await expect(new ClientsService(db, failing).create({ name: 'Kafe' }, actor)).rejects.toThrow('audit down');
    expect(await db.select().from(schema.client)).toHaveLength(0);
  });

  it('patch rolls the change back when the audit write fails', async () => {
    const c = await service.create({ name: 'Kafe' }, actor);
    const failing = new AuditService();
    jest.spyOn(failing, 'record').mockRejectedValue(new Error('audit down'));
    await expect(new ClientsService(db, failing).patch(c.id, { name: 'Novo' }, actor)).rejects.toThrow('audit down');
    expect((await service.get(c.id)).name).toBe('Kafe');
  });

  it('clears an optional field with null or an empty string', async () => {
    const c = await service.create({ name: 'Kafe', pib: '123456789', notes: 'x' }, actor);
    const r = await service.patch(c.id, { pib: null, notes: '' }, actor);
    expect(r).toMatchObject({ pib: null, notes: null });
  });

  it('rejects an empty patch', async () => {
    const c = await service.create({ name: 'Kafe' }, actor);
    await expect(service.patch(c.id, {}, actor)).rejects.toMatchObject({ status: 422 });
    await expect(service.patch(c.id, { unknownField: 1 }, actor)).rejects.toMatchObject({ status: 422 });
  });
});
