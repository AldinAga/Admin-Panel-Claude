'use client';

import { Suspense, useState } from 'react';
import Link from 'next/link';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import DataState from '@/components/DataState';
import Pagination from '@/components/Pagination';
import StatusBadge from '@/components/StatusBadge';
import { GlassCard } from '@/components/glass/GlassCard';
import { useInvoices, type InvoiceFilters } from '@/hooks/useInvoices';
import { formatDate } from '@/lib/format';
import { formatMoney } from '@/lib/money';
import { deliveryErrorLabel, statusLabel } from '@/lib/status-labels';

function InvoiceList({ filters }: { filters: InvoiceFilters }) {
  // Page 1 has no cursor; the list is remounted (keyed on the filters) when they change, which resets this history.
  const [cursors, setCursors] = useState<(string | undefined)[]>([undefined]);
  const cursor = cursors[cursors.length - 1];
  const { data, isLoading, error, refetch, isFetching } = useInvoices(filters, cursor);

  return (
    <GlassCard className="table-card">
      <DataState
        isLoading={isLoading}
        error={error}
        isEmpty={!data || data.items.length === 0}
        emptyMessage="Nema faktura za izabrane filtere."
        onRetry={() => void refetch()}
      >
        {data && (
          <div className="data-scroll">
            <table aria-label="Fakture" className="data-table">
              <thead>
                <tr>
                  <th scope="col">Broj</th>
                  <th scope="col">Klijent</th>
                  <th scope="col">Period</th>
                  <th scope="col">Izdata</th>
                  <th scope="col">Dospeva</th>
                  <th scope="col" className="num">
                    Iznos
                  </th>
                  <th scope="col" className="num">
                    Plaćeno
                  </th>
                  <th scope="col">Status</th>
                  <th scope="col">SEF</th>
                </tr>
              </thead>
              <tbody>
                {data.items.map((i) => (
                  <tr key={i.id}>
                    <td className="font-medium">
                      <Link href={`/invoices/${i.id}`} className="link-accent">
                        {i.number}
                      </Link>
                    </td>
                    <td>{i.clientName}</td>
                    <td>
                      {formatDate(i.periodStart)} – {formatDate(i.periodEnd)}
                    </td>
                    <td>{formatDate(i.issueDate)}</td>
                    <td>{formatDate(i.dueDate)}</td>
                    <td className="num tabular">{formatMoney(i.totalMinor, i.currency)}</td>
                    <td className="num tabular">{formatMoney(i.paidMinor, i.currency)}</td>
                    <td>
                      <StatusBadge status={i.status} />
                      {i.overdue && <StatusBadge status="overdue" />}
                    </td>
                    <td>
                      {/* The error sits in a title for hover and in hidden text for screen readers. */}
                      <span title={i.sefError ? deliveryErrorLabel(i.sefError, 'sef') : undefined}>
                        <StatusBadge status={i.sefStatus} />
                        {i.sefError && <span className="sr-only">{deliveryErrorLabel(i.sefError, 'sef')}</span>}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </DataState>
      <Pagination
        label="Fakture"
        nextCursor={data?.nextCursor ?? null}
        canGoBack={cursors.length > 1}
        isFetching={isFetching}
        onNext={(next) => setCursors((c) => [...c, next])}
        onPrevious={() => setCursors((c) => c.slice(0, -1))}
      />
    </GlassCard>
  );
}

function InvoicesView() {
  const params = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();

  // Filters live in the URL so a link to a filtered view works. Unknown values mean "no filter".
  const rawStatus = params.get('status');
  const filters: InvoiceFilters = {
    clientId: params.get('clientId') ?? '',
    status: rawStatus === 'issued' || rawStatus === 'paid' || rawStatus === 'void' || rawStatus === 'credited' ? rawStatus : '',
    overdue: params.get('overdue') === 'true',
    sefFailed: params.get('sef') === 'failed',
  };

  function setParam(key: string, value: string | null) {
    const next = new URLSearchParams(params.toString());
    if (value) next.set(key, value);
    else next.delete(key);
    const qs = next.toString();
    router.replace(qs ? `${pathname}?${qs}` : pathname);
  }

  return (
    <div className="space-y-4">
      <div className="toolbar">
        <label className="text-sm">
          <span className="field-label">Status</span>
          <select value={filters.status} onChange={(e) => setParam('status', e.target.value)} className="glass-input glass-input-inline">
            <option value="">Sve</option>
            <option value="issued">{statusLabel('issued')}</option>
            <option value="paid">{statusLabel('paid')}</option>
            <option value="void">{statusLabel('void')}</option>
            <option value="credited">{statusLabel('credited')}</option>
          </select>
        </label>
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={filters.overdue} onChange={(e) => setParam('overdue', e.target.checked ? 'true' : null)} />
          Samo dospele
        </label>
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={filters.sefFailed} onChange={(e) => setParam('sef', e.target.checked ? 'failed' : null)} />
          SEF neuspeo
        </label>
        {filters.clientId && (
          <button type="button" onClick={() => setParam('clientId', null)} className="btn-glass btn-sm">
            Ukloni filter klijenta
          </button>
        )}
      </div>
      <InvoiceList key={JSON.stringify(filters)} filters={filters} />
    </div>
  );
}

export default function InvoicesPage() {
  return (
    <div className="page">
      <h1 className="page-title-sr">Fakture</h1>
      {/* useSearchParams needs a Suspense boundary for static rendering at build time. */}
      <Suspense fallback={null}>
        <InvoicesView />
      </Suspense>
    </div>
  );
}
