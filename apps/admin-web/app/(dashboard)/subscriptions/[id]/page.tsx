'use client';

import { useState } from 'react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import DataState from '@/components/DataState';
import StatusBadge from '@/components/StatusBadge';
import SubscriptionForm from '@/components/SubscriptionForm';
import { useMe } from '@/hooks/useMe';
import { useCatalogue, usePlans, useProduct } from '@/hooks/useProducts';
import { useClient } from '@/hooks/useClients';
import { useSubscription, useUpdateSubscription, type SubscriptionInput } from '@/hooks/useSubscriptions';
import { formatDate } from '@/lib/format';
import { can } from '@/lib/permissions';
import type { SubscriptionDetail } from '@/lib/schemas';

const card = 'rounded-lg border border-gray-200 bg-white p-4 dark:border-gray-700 dark:bg-gray-800';

function SubscriptionBody({ detail }: { detail: SubscriptionDetail }) {
  const { data: me } = useMe();
  const client = useClient(detail.clientId);
  const product = useProduct(detail.productId);
  const catalogue = useCatalogue(detail.productId);
  const plans = usePlans(detail.productId);
  const update = useUpdateSubscription(detail.clientId, detail.id);
  // Bumped after each save: the form takes its initial values once, so it is remounted on the re-read detail.
  const [saves, setSaves] = useState(0);
  const [notice, setNotice] = useState<string | null>(null);

  const planName = plans.data?.items.find((p) => p.id === detail.planId)?.name;

  async function save(values: SubscriptionInput) {
    setNotice(null);
    await update.mutateAsync(values);
    setSaves((n) => n + 1);
    setNotice('Pretplata je sačuvana.');
  }

  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <h1 className="admin-heading text-2xl font-bold">
            {product.data?.name ?? 'Pretplata'}
            {planName ? ` · ${planName}` : ''}
          </h1>
          <StatusBadge status={detail.status} />
        </div>
        <Link href={`/clients/${detail.clientId}`} className="text-sm text-primary-600 hover:underline">
          {client.data?.name ?? 'Klijent'}
        </Link>
      </div>
      <p className="text-sm text-gray-500 dark:text-gray-400">
        Period: {formatDate(detail.currentPeriodStart)} – {formatDate(detail.currentPeriodEnd)}
      </p>
      {notice && (
        <p role="status" className="rounded-md border border-green-300 bg-green-50 p-3 text-sm text-green-800 dark:bg-green-900/30 dark:text-green-200">
          {notice}
        </p>
      )}
      <DataState
        isLoading={catalogue.isLoading || plans.isLoading}
        error={catalogue.error ?? plans.error}
        isEmpty={!catalogue.data || !plans.data}
        onRetry={() => {
          void catalogue.refetch();
          void plans.refetch();
        }}
      >
        {catalogue.data && plans.data && (
          <section className={card}>
            <SubscriptionForm
              key={`${detail.id}:${saves}`}
              catalogue={catalogue.data}
              plans={plans.data.items}
              clientId={detail.clientId}
              subscription={detail}
              readOnly={!can(me, 'subscription.write')}
              submitLabel="Sačuvaj"
              onSubmit={save}
            />
          </section>
        )}
      </DataState>
      {/* Task 9 adds the installations of this subscription here, with its "Nova instalacija" action. */}
    </>
  );
}

export default function SubscriptionPage() {
  const { id } = useParams<{ id: string }>();
  const { data, isLoading, error, refetch } = useSubscription(id);
  return (
    <div className="space-y-6">
      <DataState isLoading={isLoading} error={error} isEmpty={!data} emptyMessage="Pretplata nije pronađena." onRetry={() => void refetch()}>
        {data && <SubscriptionBody detail={data} />}
      </DataState>
    </div>
  );
}
