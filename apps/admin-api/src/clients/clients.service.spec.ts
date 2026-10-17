import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { AuditService } from '../audit/audit.service';
import { Db } from '../db/database.module';
import * as schema from '../db/schema';
import { resetDb, setupTestDb } from '../../test/db-harness';
import { ClientsService } from './clients.service';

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
  describe('list q filter', () => {
    const names = (page: { items: { name: string }[] }) => page.items.map((i) => i.name).sort();

    it('matches the name or the legal name, case-insensitively, as a substring', async () => {
      await service.create({ name: 'Picerija Dorćol' }, actor);
      await service.create({ name: 'Kafe Luna', legalName: 'Dorado d.o.o.' }, actor);
      await service.create({ name: 'Bistro' }, actor);
      expect(names(await service.list({ q: 'dor' }))).toEqual(['Kafe Luna', 'Picerija Dorćol']);
      expect(names(await service.list({ q: 'BISTRO' }))).toEqual(['Bistro']);
    });

    it('treats % and _ as literal characters, not wildcards', async () => {
      await service.create({ name: '100% Burger' }, actor);
      await service.create({ name: 'Ab_cd' }, actor);
      await service.create({ name: 'Abxcd' }, actor);
      await service.create({ name: 'Back\\slash' }, actor);
      expect(names(await service.list({ q: '%' }))).toEqual(['100% Burger']);
      expect(names(await service.list({ q: 'b_c' }))).toEqual(['Ab_cd']);
      expect(names(await service.list({ q: '\\' }))).toEqual(['Back\\slash']);
    });

    it('is parameterised: SQL in q is just text and matches nothing', async () => {
      await service.create({ name: 'Kafe' }, actor);
      expect((await service.list({ q: "'; DROP TABLE client; --" })).items).toEqual([]);
      expect(await db.select().from(schema.client)).toHaveLength(1);
    });

    it('combines with the status filter', async () => {
      await service.create({ name: 'Luna' }, actor);
      await service.create({ name: 'Lunar', status: 'archived' }, actor);
      await service.create({ name: 'Zora' }, actor);
      expect(names(await service.list({ q: 'lun', status: 'active' }))).toEqual(['Luna']);
    });

    it('rejects a blank, repeated or over-long q', async () => {
      await expect(service.list({ q: '' })).rejects.toMatchObject({ status: 400 });
      await expect(service.list({ q: ['a', 'b'] })).rejects.toMatchObject({ status: 400 });
      await expect(service.list({ q: 'x'.repeat(101) })).rejects.toMatchObject({ status: 400 });
      expect((await service.list({ q: 'x'.repeat(100) })).items).toEqual([]);
    });
  });
});
