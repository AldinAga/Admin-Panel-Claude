'use client';

import Link from 'next/link';
import DataState from '@/components/DataState';
import StatusBadge from '@/components/StatusBadge';
import { GlassCard } from '@/components/glass/GlassCard';
import { useBillingSummary, useRecentInvoices, useRecentPayments } from '@/hooks/useBillingSummary';
import { formatDate } from '@/lib/format';
import { formatMoney } from '@/lib/money';

/** The client's billing position: per currency what is open, overdue and prepaid, plus the latest invoices and payments. */
export function ClientBillingCard({ clientId }: { clientId: string }) {
  const summary = useBillingSummary(clientId);
  const invoices = useRecentInvoices(clientId);
  const payments = useRecentPayments(clientId);

  const isLoading = summary.isLoading || invoices.isLoading || payments.isLoading;
  const error = summary.error ?? invoices.error ?? payments.error;
  const isEmpty = !summary.data || (summary.data.currencies.length === 0 && !invoices.data?.items.length && !payments.data?.items.length);
  const retry = () => {
    void summary.refetch();
    void invoices.refetch();
    void payments.refetch();
  };

  return (
    <GlassCard as="section" className="card-pad" aria-labelledby="client-billing-title">
      <div className="card-head">
        <h2 id="client-billing-title" className="card-title">
          Fakturisanje
        </h2>
        <div className="flex gap-3 text-sm">
          <Link href={`/invoices?clientId=${encodeURIComponent(clientId)}`} className="link-accent">
            Sve fakture
          </Link>
          <Link href={`/payments?clientId=${encodeURIComponent(clientId)}`} className="link-accent">
            Sve uplate
          </Link>
        </div>
      </div>
      <DataState isLoading={isLoading} error={error} isEmpty={isEmpty} emptyMessage="Klijent još nema faktura ni uplata." onRetry={retry}>
        {summary.data && (
          <div className="space-y-4">
            {summary.data.currencies.length > 0 && (
              <div className="data-scroll">
                <table aria-label="Stanje po valutama" className="data-table">
                  <thead>
                    <tr>
                      <th scope="col">Valuta</th>
                      <th scope="col" className="num">
                        Otvoreno
                      </th>
                      <th scope="col" className="num">
                        Dospelo
                      </th>
                      <th scope="col" className="num">
                        Pretplata
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {summary.data.currencies.map((c) => (
                      <tr key={c.currency}>
                        <td className="font-medium">{c.currency}</td>
                        <td className="num tabular">{formatMoney(c.openMinor, c.currency)}</td>
                        <td className="num tabular">{formatMoney(c.overdueMinor, c.currency)}</td>
                        <td className="num tabular">{formatMoney(c.creditMinor, c.currency)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            <p className="text-sm text-soft">
              Otvorenih faktura: {summary.data.openInvoices}, od toga dospelih: {summary.data.overdueInvoices}. Poslednja uplata:{' '}
              {formatDate(summary.data.lastPaymentOn)}.
            </p>
            <div className="grid gap-4 sm:grid-cols-2">
              <div className="data-scroll">
                <table aria-label="Poslednje fakture" className="data-table">
                  <thead>
                    <tr>
                      <th scope="col">Faktura</th>
                      <th scope="col" className="num">
                        Iznos
                      </th>
                      <th scope="col">Status</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(invoices.data?.items ?? []).map((i) => (
                      <tr key={i.id}>
                        <td>
                          <Link href={`/invoices/${i.id}`} className="link-accent">
                            {i.number}
                          </Link>
                        </td>
                        <td className="num tabular">{formatMoney(i.totalMinor, i.currency)}</td>
                        <td>
                          <StatusBadge status={i.overdue ? 'overdue' : i.status} />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <div className="data-scroll">
                <table aria-label="Poslednje uplate" className="data-table">
                  <thead>
                    <tr>
                      <th scope="col">Uplata</th>
                      <th scope="col" className="num">
                        Iznos
                      </th>
                      <th scope="col">Status</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(payments.data?.items ?? []).map((p) => (
                      <tr key={p.id}>
                        <td>
                          <Link href={`/payments/${p.id}`} className="link-accent">
                            {formatDate(p.receivedOn)}
                          </Link>
                        </td>
                        <td className="num tabular">{formatMoney(p.amountMinor, p.currency)}</td>
                        <td>
                          <StatusBadge status={p.status} />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        )}
      </DataState>
    </GlassCard>
  );
}
