import type { Db } from '../db/database.module';
import type { InstallationRow } from '../installation-api/installation-auth.guard';
import { CrashReportsService } from './crash-reports.service';

// A thenable that answers every builder call with itself and resolves to `rows`.
const chain = (rows: unknown[]): unknown => {
  const p: unknown = new Proxy(function () {}, {
    get: (_t, k) => (k === 'then' ? (resolve: (v: unknown) => void) => resolve(rows) : () => p),
  });
  return p;
};

describe('CrashReportsService.intake conflict path (review m7)', () => {
  it('a conflict whose original row is gone answers a clear 409, not a TypeError', async () => {
    // select #1 = product key, insert = conflict (no row returned), select #2 = the "earlier" row, already purged.
    const selects = [chain([{ key: 'pos' }]), chain([])];
    const db = { select: () => selects.shift(), insert: () => chain([]) } as unknown as Db;
    const service = new CrashReportsService(db);
    const body = { product: 'pos', version: '1.0.0', occurredAt: new Date().toISOString(), message: 'boom', reportId: '5b0d6b1e-8a5f-4c1e-9d55-0d3a2f2f1a11' };
    const installation = { id: 'i1', subscriptionId: 's1' } as unknown as InstallationRow;
    await expect(service.intake(installation, body, 100)).rejects.toMatchObject({ code: 'crash_report_conflict', status: 409 });
  });
});

const INSTALLATION = { id: 'i1', subscriptionId: 's1' } as unknown as InstallationRow;
const LEAKY = 'GET https://h.rs/v1/keys?token=s3cr3tValue99 failed, Authorization: Bearer abc123def456ghi789';

describe('CrashReportsService secrets inside message and stack', () => {
  it('intake stores message, stack and context strings without the secret', async () => {
    let stored: Record<string, unknown> | undefined;
    const selects = [chain([{ key: 'pos' }])];
    const db = {
      select: () => selects.shift(),
      insert: () => ({ values: (v: Record<string, unknown>) => ((stored = v), chain([{ id: 'r1' }])) }),
    } as unknown as Db;
    const body = {
      product: 'pos', version: '1.0.0', occurredAt: new Date().toISOString(), message: LEAKY, stack: `Error: ${LEAKY}\n    at x (a.js:1:1)`,
      context: { url: LEAKY, table: 12, authToken: 'x' },
    };
    await new CrashReportsService(db).intake(INSTALLATION, body, 100);
    const dump = JSON.stringify(stored);
    expect(dump).not.toContain('s3cr3tValue99');
    expect(dump).not.toContain('abc123def456ghi789');
    expect(stored).toMatchObject({ message: expect.stringContaining('GET https://h.rs/v1/keys?token=[redacted]') });
    expect(stored!.stack).toContain('at x (a.js:1:1)');
    expect(stored!.context).toMatchObject({ table: 12, authToken: '[redacted]' });
  });

  it('get and list clean a row that was stored before intake redacted by value; the row itself is untouched', async () => {
    const row = {
      id: '5b0d6b1e-8a5f-4c1e-9d55-0d3a2f2f1a11', installationId: 'i1', installationName: 'Kasa 1', clientName: 'Kafe', product: 'pos', version: '1.0.0',
      occurredAt: new Date('2027-01-01T10:00:00Z'), receivedAt: new Date('2027-01-01T10:00:01Z'), message: LEAKY, stack: `Error: ${LEAKY}`,
      context: { url: LEAKY }, ts: '2027-01-01 10:00:01+00',
    };
    const db = { select: () => chain([row]) } as unknown as Db;
    const service = new CrashReportsService(db);
    const detail = await service.get(row.id);
    const page = await service.list({});
    for (const out of [JSON.stringify(detail), JSON.stringify(page)]) {
      expect(out).not.toContain('s3cr3tValue99');
      expect(out).not.toContain('abc123def456ghi789');
    }
    expect(detail.message).toContain('token=[redacted]');
    expect(row.message).toBe(LEAKY);
  });
});
