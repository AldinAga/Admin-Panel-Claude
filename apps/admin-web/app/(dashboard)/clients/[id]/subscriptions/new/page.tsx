'use client';

import { useState } from 'react';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import DataState from '@/components/DataState';
import { FormField } from '@/components/FormField';
import SubscriptionForm from '@/components/SubscriptionForm';
import { useClient } from '@/hooks/useClients';
import { useMe } from '@/hooks/useMe';
import { useCatalogue, usePlans, useProducts } from '@/hooks/useProducts';
import { useCreateSubscription, type SubscriptionInput } from '@/hooks/useSubscriptions';
import { can } from '@/lib/permissions';

const inputClass = 'w-full rounded-md border border-gray-300 px-3 py-2 text-sm dark:border-gray-600 dark:bg-gray-800';

function NewForProduct({ clientId, productId }: { clientId: string; productId: string }) {
  const router = useRouter();
  const catalogue = useCatalogue(productId);
  const plans = usePlans(productId);
  const create = useCreateSubscription(clientId);

  async function save(values: SubscriptionInput) {
    const created = await create.mutateAsync(values);
    router.push(`/subscriptions/${created.id}`);
  }

  return (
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
        <SubscriptionForm
          catalogue={catalogue.data}
          plans={plans.data.items}
          clientId={clientId}
          submitLabel="Sačuvaj"
          onSubmit={save}
          onCancel={() => router.push(`/clients/${clientId}`)}
        />
      )}
    </DataState>
  );
}

export default function NewSubscriptionPage() {
  const { id } = useParams<{ id: string }>();
  const { data: me, isLoading: meLoading } = useMe();
  const client = useClient(id);
  // Only active products take new subscriptions (409 product_archived otherwise).
  const products = useProducts('active');
  const [productId, setProductId] = useState('');

  return (
    <div className="space-y-6">
      <DataState
        isLoading={client.isLoading || meLoading}
        error={client.error}
        isEmpty={!client.data}
        emptyMessage="Klijent nije pronađen."
        onRetry={() => void client.refetch()}
      >
        {client.data && (
          <>
            <div>
              <h1 className="admin-heading text-2xl font-bold">Nova pretplata</h1>
              <Link href={`/clients/${client.data.id}`} className="text-sm text-primary-600 hover:underline">
                {client.data.name}
              </Link>
            </div>
            {!can(me, 'subscription.write') ? (
              <p role="alert" className="rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-800">
                Nemate dozvolu da pravite pretplate.
              </p>
            ) : client.data.status === 'archived' ? (
              <p role="alert" className="rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-800">
                Klijent je arhiviran i ne prihvata nove pretplate.
              </p>
            ) : (
              <>
                <DataState
                  isLoading={products.isLoading}
                  error={products.error}
                  isEmpty={!products.data || products.data.items.length === 0}
                  emptyMessage="Nema aktivnih proizvoda."
                  onRetry={() => void products.refetch()}
                >
                  <div className="max-w-sm">
                    <FormField label="Proizvod">
                      {(p) => (
                        <select {...p} value={productId} onChange={(e) => setProductId(e.target.value)} className={inputClass}>
                          <option value="">Izaberite proizvod</option>
                          {products.data?.items.map((pr) => (
                            <option key={pr.id} value={pr.id}>
                              {pr.name}
                            </option>
                          ))}
                        </select>
                      )}
                    </FormField>
                  </div>
                </DataState>
                {/* Keyed by product: plans and modules of one product must never leak into another's form. */}
                {productId && <NewForProduct key={productId} clientId={client.data.id} productId={productId} />}
              </>
            )}
          </>
        )}
      </DataState>
    </div>
  );
}
