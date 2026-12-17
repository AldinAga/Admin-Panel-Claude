'use client';

import { useState } from 'react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { AllocateCreditDialog } from '@/components/AllocateCreditDialog';
import DataState from '@/components/DataState';
import { ReversePaymentDialog } from '@/components/ReversePaymentDialog';
import StatusBadge from '@/components/StatusBadge';
import { GlassCard } from '@/components/glass/GlassCard';
import { useMe } from '@/hooks/useMe';
import { usePayment } from '@/hooks/usePayments';
import { formatDate, formatDateTime } from '@/lib/format';
import { formatMoney } from '@/lib/money';
import { can } from '@/lib/permissions';
import type { Payment } from '@/lib/schemas';

function PaymentBody({ payment }: { payment: Payment }) {
  const { data: me } = useMe();
  const [reversing, setReversing] = useState(false);
  const [allocating, setAllocating] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);
  const money = (m: number) => formatMoney(m, payment.currency);
  const fields: [string, React.ReactNode][] = [
    ['Klijent', <Link key="c" href={`/clients/${payment.clientId}`} className="link-accent">{payment.clientName}</Link>],
    ['Iznos', money(payment.amountMinor)],
    ['Raspoređeno', money(payment.allocatedMinor)],
    // A reversed payment keeps its allocations but is no longer credit for the client.
    ['Preplata', payment.status === 'reversed' ? '—' : money(payment.amountMinor - payment.allocatedMinor)],
    ['Datum uplate', formatDate(payment.receivedOn)],
    // Cash paid in EUR: the amounts above are the RSD booked from this EUR amount at the NBS rate the operator entered.
    ...(payment.eurMinor != null && payment.nbsRate != null
      ? ([['Primljeno u EUR', formatMoney(payment.eurMinor, 'EUR')], ['Kurs NBS', payment.nbsRate.replace('.', ',')]] as [string, React.ReactNode][])
      : []),
    ['Izvor', <StatusBadge key="s" status={payment.source} />],
    ['Poziv na broj', payment.reference || '—'],
    ['Napomena', payment.note || '—'],
    ['Evidentirana', formatDateTime(payment.createdAt)],
  ];
  if (payment.status === 'reversed') {
    fields.push(['Poništena', formatDateTime(payment.reversedAt)], ['Razlog poništenja', payment.reverseReason ?? '—']);
  }

  return (
    <div className="space-y-4">
      <div className="toolbar toolbar-start">
        <StatusBadge status={payment.status} />
        {payment.source === 'bank_import' && payment.bankLineId && <span className="text-sm text-soft">Proknjiženo iz bankovnog izvoda.</span>}
        {can(me, 'invoice.write') && payment.status === 'posted' && payment.amountMinor > payment.allocatedMinor && (
          <button type="button" onClick={() => setAllocating(true)} className="btn-glass">
            Rasporedi preplatu
          </button>
        )}
        {can(me, 'invoice.write') && payment.status === 'posted' && (
          <button type="button" onClick={() => setReversing(true)} className="btn-glass-danger toolbar-push">
            Poništi uplatu
          </button>
        )}
      </div>
      <GlassCard as="dl" className="card-pad detail-list sm:grid-cols-2">
        {fields.map(([label, value]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </GlassCard>
      <GlassCard className="table-card">
        {payment.allocations.length === 0 ? (
          <p className="empty-state">Uplata nije raspoređena ni na jednu fakturu.</p>
        ) : (
          <div className="data-scroll">
            <table className="data-table" aria-label="Raspodela uplate">
              <thead>
                <tr>
                  <th scope="col">Faktura</th>
                  <th scope="col" className="num">Iznos</th>
                </tr>
              </thead>
              <tbody>
                {payment.allocations.map((a) => (
                  <tr key={a.invoiceId}>
                    <td>
                      <Link href={`/invoices/${a.invoiceId}`} className="link-accent">
                        {a.invoiceNumber}
                      </Link>
                    </td>
                    <td className="num tabular">{money(a.amountMinor)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </GlassCard>
      {refusal && (
        <p role="alert" className="notice notice-danger">
          {refusal}
        </p>
      )}
      {allocating && <AllocateCreditDialog payment={payment} onClose={() => setAllocating(false)} />}
      <ReversePaymentDialog open={reversing} paymentId={payment.id} onClose={() => setReversing(false)} onRefused={setRefusal} />
    </div>
  );
}

export default function PaymentDetailPage() {
  const { id } = useParams<{ id: string }>();
  const { data, isLoading, error, refetch } = usePayment(id);
  return (
    <div className="page">
      <h1 className="page-title-sr">Uplata</h1>
      <DataState isLoading={isLoading} error={error} isEmpty={!data} emptyMessage="Uplata nije pronađena." onRetry={() => void refetch()}>
        {data && <PaymentBody payment={data} />}
      </DataState>
    </div>
  );
}
