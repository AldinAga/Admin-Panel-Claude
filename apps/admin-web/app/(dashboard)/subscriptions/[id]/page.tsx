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
import { GlassCard } from '@/components/glass/GlassCard';

function SubscriptionBody({ detail }: { detail: SubscriptionDetail }) {
  const { data: me } = useMe();
  const client = useClient(detail.clientId);
  const product = useProduct(detail.productId);
  const catalogue = useCatalogue(detail.productId);
  const plans = usePlans(detail.productId);
  const update = useUpdateSubscription(detail.clientId, detail.id);
  const [notice, setNotice] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [inviting, setInviting] = useState(false);
  const action = useSearchParams().get('action');
  const router = useRouter();
  const pathname = usePathname();
  const canReadInstallations = can(me, 'installation.read');
  const installations = useSubscriptionInstallations(detail.id, canReadInstallations);

  // The form takes its initial values once, so it is re-keyed on the saved values themselves. A save counter raced
  // the re-read: mutateAsync can resolve a render before the new detail arrives, remounting the form on the OLD one.
  const formKey = JSON.stringify([
    detail.id,
    detail.planId,
    detail.status,
    detail.currentPeriodStart,
    detail.currentPeriodEnd,
    detail.limitOverrides,
    detail.effective.modules,
  ]);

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
    setNotice('Pretplata je sačuvana.');
  }

  return (
    <>
      <div className="page-head">
        <div className="flex items-center gap-3">
          <h1 className="page-title">
            {product.data?.name ?? 'Pretplata'}
            {planName ? ` · ${planName}` : ''}
          </h1>
          <StatusBadge status={detail.status} />
        </div>
        <Link href={`/clients/${detail.clientId}`} className="text-sm link-accent">
          {client.data?.name ?? 'Klijent'}
        </Link>
      </div>
      <p className="text-sm text-soft">
        Period: {formatDate(detail.currentPeriodStart)} – {formatDate(detail.currentPeriodEnd)}
      </p>
      {notice && (
        <p role="status" className="notice notice-ok">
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
          <GlassCard as="section" className="card-pad">
            <SubscriptionForm
              key={formKey}
              catalogue={catalogue.data}
              plans={plans.data.items}
              clientId={detail.clientId}
              subscription={detail}
              readOnly={!can(me, 'subscription.write')}
              submitLabel="Sačuvaj"
              onSubmit={save}
            />
          </GlassCard>
        )}
      </DataState>
      {can(me, 'subscription.write') && (
        <GlassCard as="section" className="card-pad">
          <div className="page-head">
            <div>
              <h2 className="card-title">Vlasnik lokala</h2>
              <p className="text-sm text-soft">Jednokratna pozivnica kojom vlasnik sam postavlja pristup. Važi 72 sata.</p>
            </div>
            <button type="button" onClick={() => setInviting(true)} className="btn-glass-primary btn-sm">
              Pozivnica za vlasnika
            </button>
          </div>
        </GlassCard>
      )}
      {canReadInstallations && (
        <GlassCard as="section" className="card-pad">
          <div className="card-head">
            <h2 className="card-title">Instalacije</h2>
            {can(me, 'installation.create') && (
              <button type="button" disabled={!product.data} onClick={() => setCreating(true)} className="btn-glass-primary btn-sm">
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
              <div className="data-scroll">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th scope="col">Naziv</th>
                      <th scope="col">Status</th>
                      <th scope="col">Verzija</th>
                      <th scope="col">Poslednji signal</th>
                    </tr>
                  </thead>
                  <tbody>
                    {installations.data.items.map((i) => (
                      <tr key={i.id}>
                        <td className="font-medium">
                          <Link href={`/installations/${i.id}`} className="link-accent">
                            {i.name ?? i.id}
                          </Link>
                        </td>
                        <td>
                          <StatusBadge status={i.status} />
                        </td>
                        <td>{i.version ?? '—'}</td>
                        <td>{formatDateTime(i.lastHeartbeatAt)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </DataState>
        </GlassCard>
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
    <div className="page">
      {/* The record's own h1 exists only once loaded; until then, and on error, a hidden one keeps the outline. */}
      {!data && <h1 className="page-title-sr">Pretplata</h1>}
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
