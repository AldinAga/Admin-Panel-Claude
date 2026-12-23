import { Logger } from '@nestjs/common';
import type { AuditService } from '../audit/audit.service';
import type { Db } from '../db/database.module';
import { LoginAuditService } from './login-audit';

describe('LoginAuditService', () => {
  const record = jest.fn();
  const db = { transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn({ tx: true }) } as unknown as Db;
  const service = () => new LoginAuditService(db, { record } as unknown as AuditService);
  let now = 1_000_000;

  beforeEach(() => {
    record.mockReset().mockResolvedValue(undefined);
    now = 1_000_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  // Mutant: dropping the window check writes a row per refused request.
  it('writes one throttled row per key and window, and another once the window is over', async () => {
    const s = service();
    for (let i = 0; i < 20; i++) await s.throttled('key-a', 60_000, 5, '203.0.113.1');
    expect(record).toHaveBeenCalledTimes(1);
    now += 59_999;
    await s.throttled('key-a', 60_000, 5, '203.0.113.1');
    expect(record).toHaveBeenCalledTimes(1);
    now += 1;
    await s.throttled('key-a', 60_000, 5, '203.0.113.1');
    expect(record).toHaveBeenCalledTimes(2);
  });

  it('keeps separate windows per key', async () => {
    const s = service();
    await s.throttled('key-a', 60_000, 5, '203.0.113.1');
    await s.throttled('key-b', 900_000, 10, '203.0.113.2');
    expect(record).toHaveBeenCalledTimes(2);
    expect(record.mock.calls[1][1]).toMatchObject({ action: 'operator.login_throttled', after: { limit: 10, windowSeconds: 900 }, ip: '203.0.113.2' });
  });

  it('the throttled row is a system event on no entity and carries no request data', async () => {
    await service().throttled('k', 60_000, 5, '203.0.113.1');
    expect(record.mock.calls[0][1]).toEqual({
      actorType: 'system',
      actorId: null,
      action: 'operator.login_throttled',
      entityType: 'operator',
      entityId: null,
      before: null,
      after: { limit: 5, windowSeconds: 60 },
      ip: '203.0.113.1',
    });
  });

  it('remembers at most 10000 windows: past that the expired ones go, then the map is reset instead of growing', async () => {
    const s = service();
    for (let i = 0; i < 10_000; i++) await s.throttled(`k${i}`, 1_000, 1, undefined);
    now += 1_001;
    await s.throttled('fresh', 1_000, 1, undefined);
    expect((s as unknown as { throttledUntil: Map<string, number> }).throttledUntil.size).toBe(1);
    for (let i = 0; i < 10_000; i++) await s.throttled(`live${i}`, 60_000, 1, undefined);
    await s.throttled('overflow', 60_000, 1, undefined);
    expect((s as unknown as { throttledUntil: Map<string, number> }).throttledUntil.size).toBeLessThanOrEqual(10_000);
  });

  it('a failing audit write never throws out of failure() or throttled()', async () => {
    record.mockRejectedValue(new Error('audit down'));
    const s = service();
    await expect(s.failure('op-1', 'bad_password', '203.0.113.1')).resolves.toBeUndefined();
    await expect(s.throttled('k', 60_000, 5, '203.0.113.1')).resolves.toBeUndefined();
  });

  it('a failure row names the target operator as the entity, never as the actor', async () => {
    await service().failure('op-1', 'bad_totp', '203.0.113.1');
    await service().failure(null, 'unknown_email', undefined);
    expect(record.mock.calls[0][1]).toMatchObject({ actorType: 'system', actorId: null, entityId: 'op-1', after: { reason: 'bad_totp' } });
    expect(record.mock.calls[1][1]).toMatchObject({ actorType: 'system', actorId: null, entityId: null, after: { reason: 'unknown_email' } });
  });
});
