import type { QueryClient } from '@tanstack/react-query';

/** One place for the cache keys of everything billing touches, so a write and a read can never disagree on a name. */
export const billingKeys = {
  /** Prefix of the three client billing card queries. */
  card: ['billing'] as const,
  summary: (clientId: string) => ['billing', 'summary', clientId] as const,
  recentInvoices: (clientId: string) => ['billing', 'recent-invoices', clientId] as const,
  recentPayments: (clientId: string) => ['billing', 'recent-payments', clientId] as const,
};

// A paid invoice extends or reactivates a subscription, which changes dashboard counts and the fleet and installation rows.
const PREFIXES = [
  ['payments'],
  ['invoices'],
  ['subscriptions'],
  ['bank-imports'],
  ['bank-lines'],
  [...billingKeys.card],
  ['dashboard'],
  ['fleet'],
  ['installations'],
];

/** A payment, void, reversal or delivery retry moves invoices, subscriptions, bank lines, the client card and the fleet views. */
export function invalidateBilling(queryClient: QueryClient): Promise<unknown> {
  return Promise.all(PREFIXES.map((queryKey) => queryClient.invalidateQueries({ queryKey })));
}
