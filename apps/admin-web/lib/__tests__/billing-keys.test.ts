import { describe, expect, it } from 'vitest';
import { QueryClient } from '@tanstack/react-query';
import { invalidateBilling } from '@/lib/billing-keys';

// N12: a paid invoice extends or reactivates a subscription, which moves dashboard counts and the fleet and
// installation rows. A billing write must mark those stale, not leave them until their staleTime runs out.
describe('invalidateBilling', () => {
  const seeded = [
    ['payments', 'list'],
    ['invoices', 'detail', 'i-1'],
    ['subscriptions', 'by-client', 'c-1'],
    ['bank-lines', 'imp-1'],
    ['billing', 'summary', 'c-1'],
    ['dashboard'],
    ['dashboard', 'trends', 7],
    ['dashboard', 'trends', 30],
    ['fleet', 'list', null],
    ['fleet', 'item', 'inst-1'],
    ['installations', 'detail', 'inst-1'],
  ];

  it('marks every billing, subscription, dashboard, fleet and installation query stale', async () => {
    const qc = new QueryClient();
    for (const key of seeded) qc.setQueryData(key, { ok: true });
    qc.setQueryData(['clients', 'detail', 'c-1'], { ok: true });
    await invalidateBilling(qc);
    for (const key of seeded) expect(qc.getQueryState(key)?.isInvalidated, JSON.stringify(key)).toBe(true);
    expect(qc.getQueryState(['clients', 'detail', 'c-1'])?.isInvalidated).toBe(false);
  });
});
