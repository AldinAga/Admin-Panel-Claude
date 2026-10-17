'use client';

import { Suspense, useEffect, useState } from 'react';
import Link from 'next/link';
import { useParams, usePathname, useRouter, useSearchParams } from 'next/navigation';
import DataState from '@/components/DataState';
import StatusBadge from '@/components/StatusBadge';
import { InstallationCreateDialog } from '@/components/InstallationCreateDialog';
import { OwnerInviteDialog } from '@/components/OwnerInviteDialog';
import SubscriptionForm from '@/components/SubscriptionForm';
import { useSubscriptionInstallations } from '@/hooks/useInstallations';
import { useMe } from '@/hooks/useMe';
import { useCatalogue, usePlans, useProduct } from '@/hooks/useProducts';
import { useClient } from '@/hooks/useClients';
import { useSubscription, useUpdateSubscription, type SubscriptionInput } from '@/hooks/useSubscriptions';
import { formatDate, formatDateTime } from '@/lib/format';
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
  const [creating, setCreating] = useState(false);
  const [inviting, setInviting] = useState(false);
  const action = useSearchParams().get('action');
  const router = useRouter();
  const pathname = usePathname();
  const canReadInstallations = can(me, 'installation.read');
  const installations = useSubscriptionInstallations(detail.id, canReadInstallations);

  const planName = plans.data?.items.find((p) => p.id === detail.planId)?.name;

  // The dock's "Pozivnica" / "+ Instalacija" arrive as ?action=... . They open the same dialogs the buttons below
  // open, but only for an operator who may (the dock hides them otherwise; a hand-typed URL must not bypass that),
  // and the marker is dropped so a refresh does not reopen the dialog.
  const mayInvite = can(me, 'subscription.write');
  const mayCreate = can(me, 'installation.create');
  useEffect(() => {
    if (action !== 'invite' && action !== 'installation') return;
    // `me` loads asynchronously; leave the marker in place until the permission can be judged.
    if (!me) return;
    if (action === 'invite' && mayInvite) setInviting(true);
    if (action === 'installation' && mayCreate) setCreating(true);
    router.replace(pathname);
  }, [action, me, mayInvite, mayCreate, router, pathname]);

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
        <p
          role="status"
          className="rounded-md border border-green-300 bg-green-50 p-3 text-sm text-green-800 dark:bg-green-900/30 dark:text-green-200"
        >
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
      {can(me, 'subscription.write') && (
        <section className={card}>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="text-lg font-semibold">Vlasnik lokala</h2>
              <p className="text-sm text-gray-500 dark:text-gray-400">
                Jednokratna pozivnica kojom vlasnik sam postavlja pristup. Važi 72 sata.
              </p>
            </div>
            <button
              type="button"
              onClick={() => setInviting(true)}
              className="rounded bg-primary-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-primary-700"
            >
              Pozivnica za vlasnika
            </button>
          </div>
        </section>
      )}
      {canReadInstallations && (
        <section className={card}>
          <div className="mb-2 flex items-center justify-between">
            <h2 className="text-lg font-semibold">Instalacije</h2>
            {can(me, 'installation.create') && (
              <button
                type="button"
                disabled={!product.data}
                onClick={() => setCreating(true)}
                className="rounded bg-primary-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-primary-700 disabled:opacity-50"
              >
                Nova instalacija
              </button>
            )}
          </div>
          <DataState
            isLoading={installations.isLoading}
            error={installations.error}
            isEmpty={!installations.data || installations.data.items.length === 0}
            emptyMessage="Pretplata nema instalacija."
            onRetry={() => void installations.refetch()}
          >
            {installations.data && (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-sm">
                  <thead className="text-gray-500 dark:text-gray-400">
                    <tr>
                      <th scope="col" className="p-3">
                        Naziv
                      </th>
                      <th scope="col" className="p-3">
                        Status
                      </th>
                      <th scope="col" className="p-3">
                        Verzija
                      </th>
                      <th scope="col" className="p-3">
                        Poslednji signal
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {installations.data.items.map((i) => (
                      <tr key={i.id} className="border-t border-gray-100 dark:border-gray-700">
                        <td className="p-3 font-medium">
                          <Link href={`/installations/${i.id}`} className="text-primary-600 hover:underline">
                            {i.name ?? i.id}
                          </Link>
                        </td>
                        <td className="p-3">
                          <StatusBadge status={i.status} />
                        </td>
                        <td className="p-3">{i.version ?? '—'}</td>
                        <td className="p-3">{formatDateTime(i.lastHeartbeatAt)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </DataState>
        </section>
      )}
      {inviting && <OwnerInviteDialog subscriptionId={detail.id} onClose={() => setInviting(false)} />}
      {creating && product.data && (
        <InstallationCreateDialog
          subscriptionId={detail.id}
          deliveryKinds={product.data.deliveryKinds}
          onClose={() => setCreating(false)}
        />
      )}
    </>
  );
}

export default function SubscriptionPage() {
  const { id } = useParams<{ id: string }>();
  const { data, isLoading, error, refetch } = useSubscription(id);
  return (
    <div className="space-y-6">
      <DataState
        isLoading={isLoading}
        error={error}
        isEmpty={!data}
        emptyMessage="Pretplata nije pronađena."
        onRetry={() => void refetch()}
      >
        {/* useSearchParams needs a Suspense boundary for static rendering at build time. */}
        {data && (
          <Suspense fallback={null}>
            <SubscriptionBody detail={data} />
          </Suspense>
        )}
      </DataState>
    </div>
  );
}
