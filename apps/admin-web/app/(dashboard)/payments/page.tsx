'use client';

import { Suspense, useEffect, useState } from 'react';
import Link from 'next/link';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import DataState from '@/components/DataState';
import { PaymentDialog } from '@/components/PaymentDialog';
import Pagination from '@/components/Pagination';
import StatusBadge from '@/components/StatusBadge';
import { GlassCard } from '@/components/glass/GlassCard';
import { useMe } from '@/hooks/useMe';
import { usePayments, type PaymentStatusFilter } from '@/hooks/usePayments';
import { formatDate } from '@/lib/format';
import { formatMoney } from '@/lib/money';
import { can } from '@/lib/permissions';
import type { Payment } from '@/lib/schemas';

function PaymentList({ clientId, status }: { clientId: string; status: PaymentStatusFilter }) {
  // Page 1 has no cursor; the component is remounted (keyed on the filters) when they change, which resets this history.
  const [cursors, setCursors] = useState<(string | undefined)[]>([undefined]);
  const cursor = cursors[cursors.length - 1];
  const { data, isLoading, error, refetch, isFetching } = usePayments(clientId, status, cursor);

  return (
    <GlassCard className="table-card">
      <DataState
        isLoading={isLoading}
        error={error}
        isEmpty={!data || data.items.length === 0}
        emptyMessage="Nema uplata za izabrane filtere."
        onRetry={() => void refetch()}
      >
        {data && (
          <div className="data-scroll">
            <table className="data-table" aria-label="Uplate">
              <thead>
                <tr>
                  <th scope="col">Datum</th>
                  <th scope="col">Klijent</th>
                  <th scope="col" className="text-right">Iznos</th>
                  <th scope="col" className="text-right">Raspoređeno</th>
                  <th scope="col">Izvor</th>
                  <th scope="col">Status</th>
                  <th scope="col">Poziv na broj</th>
                </tr>
              </thead>
              <tbody>
                {data.items.map((p) => (
                  <tr key={p.id}>
                    <td>
                      <Link href={`/payments/${p.id}`} className="link-accent">
                        {formatDate(p.receivedOn)}
                      </Link>
                    </td>
                    <td>
                      <Link href={`/clients/${p.clientId}`} className="link-accent">
                        {p.clientName}
                      </Link>
                    </td>
                    <td className="text-right tabular-nums">{formatMoney(p.amountMinor, p.currency)}</td>
                    <td className="text-right tabular-nums">{formatMoney(p.allocatedMinor, p.currency)}</td>
                    <td>
                      <StatusBadge status={p.source} />
                    </td>
                    <td>
                      <StatusBadge status={p.status} />
                    </td>
                    <td>{p.reference || '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </DataState>
      <Pagination
        label="Uplate"
        nextCursor={data?.nextCursor ?? null}
        canGoBack={cursors.length > 1}
        isFetching={isFetching}
        onNext={(next) => setCursors((c) => [...c, next])}
        onPrevious={() => setCursors((c) => c.slice(0, -1))}
      />
    </GlassCard>
  );
}

function PaymentsView() {
  const params = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const { data: me } = useMe();
  const [creating, setCreating] = useState(false);
  const [prefill, setPrefill] = useState({ clientId: '', invoiceId: '' });
  const [done, setDone] = useState<Payment | null>(null);
  const mayWrite = can(me, 'invoice.write');
  const wantsNew = params.get('new') === '1';
  const clientId = params.get('clientId') ?? '';
  const invoiceId = params.get('invoiceId') ?? '';
  const raw = params.get('status');
  const status: PaymentStatusFilter = raw === 'posted' || raw === 'reversed' ? raw : '';

  function href(next: { clientId: string; status: string }) {
    const q = new URLSearchParams();
    if (next.clientId) q.set('clientId', next.clientId);
    if (next.status) q.set('status', next.status);
    const s = q.toString();
    return s ? `${pathname}?${s}` : pathname;
  }

  // "?new=1" (command palette, invoice page) opens the dialog once `me` says the operator may write, then the marker
  // is dropped so a refresh does not reopen it. The invoice and client in the URL are read into the dialog first.
  useEffect(() => {
    if (!wantsNew || !me) return;
    if (mayWrite) {
      setPrefill({ clientId, invoiceId });
      setCreating(true);
    }
    router.replace(href({ clientId, status }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wantsNew, me, mayWrite]);

  return (
    <div className="space-y-4">
      <div className="toolbar">
        <label className="text-sm">
          <span className="field-label">Status</span>
          <select
            value={status}
            onChange={(e) => router.replace(href({ clientId, status: e.target.value }))}
            className="glass-input glass-input-inline"
          >
            <option value="">Sve</option>
            <option value="posted">Proknjižene</option>
            <option value="reversed">Poništene</option>
          </select>
        </label>
        {clientId && (
          <Link href={href({ clientId: '', status })} className="btn-glass btn-sm">
            Prikaži sve klijente
          </Link>
        )}
        {mayWrite && !creating && (
          <button
            type="button"
            onClick={() => {
              setPrefill({ clientId, invoiceId: '' });
              setCreating(true);
            }}
            className="btn-glass-primary"
          >
            Nova uplata
          </button>
        )}
      </div>
      {done && (
        <div role="status" className="notice notice-ok">
          <p>
            Uplata je evidentirana.{' '}
            <Link href={`/payments/${done.id}`} className="link-accent">
              Otvori uplatu
            </Link>
          </p>
          {done.periodElapsed && <p>Plaćeni period je već istekao; izdajte fakturu za obnovu.</p>}
        </div>
      )}
      {creating && (
        <PaymentDialog
          initialClientId={prefill.clientId}
          initialInvoiceId={prefill.invoiceId}
          onClose={() => setCreating(false)}
          onCreated={(p) => {
            setDone(p);
            setCreating(false);
          }}
        />
      )}
      <PaymentList key={`${clientId}|${status}`} clientId={clientId} status={status} />
    </div>
  );
}

export default function PaymentsPage() {
  return (
    <div className="page">
      <h1 className="page-title-sr">Uplate</h1>
      {/* useSearchParams needs a Suspense boundary for static rendering at build time. */}
      <Suspense fallback={null}>
        <PaymentsView />
      </Suspense>
    </div>
  );
}
