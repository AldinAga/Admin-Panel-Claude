import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { Db, withTransaction } from '../db/database.module';
import * as schema from '../db/schema';
import { resetDb, setupTestDb } from '../../test/db-harness';
import { AuditService } from './audit.service';

describe('AuditService.record', () => {
  let pool: Pool;
  let db: Db;
  const audit = new AuditService();
  const actorId = randomUUID();

  beforeAll(async () => {
    ({ pool, db } = await setupTestDb());
  });
  afterAll(async () => {
    await pool.end();
  });
  beforeEach(async () => {
    await resetDb(db);
  });

  const event = (over: Partial<Parameters<AuditService['record']>[1]> = {}) => ({
    actorType: 'operator' as const,
    actorId,
    action: 'client.create',
    entityType: 'client',
    entityId: 'c-1',
    before: null,
    after: { name: 'Kafe' },
    ...over,
  });

  it('writes nothing when the surrounding transaction rolls back', async () => {
    await expect(
      withTransaction(db, async (tx) => {
        await audit.record(tx, event());
        throw new Error('change failed after the audit write');
      }),
    ).rejects.toThrow('change failed');
    expect(await db.select().from(schema.auditEvent)).toHaveLength(0);
  });

  it('writes exactly one row with before/after when the transaction commits', async () => {
    await withTransaction(db, (tx) =>
      audit.record(tx, event({ before: { name: 'Staro' }, after: { name: 'Novo' }, ip: '10.0.0.7' })),
    );
    const rows = await db.select().from(schema.auditEvent);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      actorType: 'operator',
      actorId,
      action: 'client.create',
      entityType: 'client',
      entityId: 'c-1',
      before: { name: 'Staro' },
      after: { name: 'Novo' },
      ip: '10.0.0.7',
    });
  });

  it('stores SQL NULL (not the JSON value null) for an absent before/after', async () => {
    await withTransaction(db, (tx) => audit.record(tx, event({ before: undefined, after: null })));
    const { rows } = await pool.query('SELECT before IS NULL AS b, after IS NULL AS a FROM audit_event');
    expect(rows[0]).toEqual({ b: true, a: true });
  });

  it('allows the system actor without an id but refuses an operator without one', async () => {
    await withTransaction(db, (tx) => audit.record(tx, event({ actorType: 'system', actorId: null })));
    await expect(
      withTransaction(db, (tx) => audit.record(tx, event({ actorType: 'operator', actorId: null }))),
    ).rejects.toThrow();
    expect(await db.select().from(schema.auditEvent)).toHaveLength(1);
  });

  it('strips secret keys at any depth before storing', async () => {
    await withTransaction(db, (tx) =>
      audit.record(
        tx,
        event({
          before: { email: 'a@b.rs', password_hash: 'h', nested: { totp_secret: 's', keep: 1 } },
          after: { passwordHash: 'h', totpSecret: 's', totp_last_step: 5, list: [{ totpLastStep: 1, ok: true }] },
        }),
      ),
    );
    const [row] = await db.select().from(schema.auditEvent);
    expect(row.before).toEqual({ email: 'a@b.rs', nested: { keep: 1 } });
    expect(row.after).toEqual({ list: [{ ok: true }] });
  });

  it('drops any key whose normalised name contains secret, token, password or private', async () => {
    await withTransaction(db, (tx) =>
      audit.record(
        tx,
        event({
          before: { client_secret: 'x', apiToken: 'x', refresh_token_hash: 'x', newPassword: 'x', private_key: 'x', PrivateKeyPem: 'x', name: 'Kafe' },
          after: { nested: [{ serviceTokenId: 'x', Secret: 'x', keep: 1 }] },
        }),
      ),
    );
    const [row] = await db.select().from(schema.auditEvent);
    expect(row.before).toEqual({ name: 'Kafe' });
    expect(row.after).toEqual({ nested: [{ keep: 1 }] });
  });

  it('drops whole-word secrets (api key, otpauth, authorization, activation code) but keeps ordinary key and code fields', async () => {
    await withTransaction(db, (tx) =>
      audit.record(
        tx,
        event({
          before: {
            apiKey: 'x', 'x-api-key': 'x', otpauthUri: 'otpauth://totp/a', Authorization: 'Bearer x', set_cookie: 'x',
            activationCode: 'ABCD-1234', recovery_code: 'x', dbCredentials: 'x',
          },
          after: {
            productKey: 'pos', module_key: 'reports', apiKeyId: 'k1', errorCode: 'E42', postalCode: '36300',
            activationCodeExpiresAt: '2027-01-02T00:00:00.000Z', name: 'Kafe',
          },
        }),
      ),
    );
    const [row] = await db.select().from(schema.auditEvent);
    expect(row.before).toEqual({});
    expect(row.after).toEqual({
      productKey: 'pos', module_key: 'reports', apiKeyId: 'k1', errorCode: 'E42', postalCode: '36300',
      activationCodeExpiresAt: '2027-01-02T00:00:00.000Z', name: 'Kafe',
    });
  });

  it('two events written in one transaction get increasing seq, in insert order', async () => {
    await withTransaction(db, async (tx) => {
      await audit.record(tx, event({ action: 'first' }));
      await audit.record(tx, event({ action: 'second' }));
    });
    const rows = await db.select().from(schema.auditEvent).orderBy(schema.auditEvent.seq);
    expect(rows.map((r) => r.action)).toEqual(['first', 'second']);
    expect(rows[0].createdAt.getTime()).toBe(rows[1].createdAt.getTime());
    expect(rows[1].seq).toBeGreaterThan(rows[0].seq);
  });

  it('the table itself refuses UPDATE and DELETE', async () => {
    await withTransaction(db, (tx) => audit.record(tx, event()));
    await expect(pool.query("UPDATE audit_event SET action = 'x'")).rejects.toThrow(/append-only/);
    await expect(pool.query('DELETE FROM audit_event')).rejects.toThrow(/append-only/);
  });
});
