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
