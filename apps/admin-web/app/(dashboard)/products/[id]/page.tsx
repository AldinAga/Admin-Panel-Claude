'use client';

import { useState } from 'react';
import { useParams } from 'next/navigation';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import DataState from '@/components/DataState';
import { FormField } from '@/components/FormField';
import { FreshTotpDialog } from '@/components/FreshTotpDialog';
import { OneTimeSecret } from '@/components/OneTimeSecret';
import PlanForm from '@/components/PlanForm';
import ProductForm from '@/components/ProductForm';
import StatusBadge from '@/components/StatusBadge';
import {
  PLANS_LIMIT,
  useCatalogue,
  useCreatePlan,
  usePlans,
  useProduct,
  useServiceTokenActions,
  useServiceTokens,
  useUpdatePlan,
  useUpdateProduct,
  type ServiceTokenRole,
} from '@/hooks/useProducts';
import { useMe } from '@/hooks/useMe';
import { formatDate, formatDateTime } from '@/lib/format';
import { formatRsd } from '@/lib/money';
import { can } from '@/lib/permissions';
import type { Catalogue, CreatedServiceToken, Plan, Product, ServiceToken } from '@/lib/schemas';

const card = 'rounded-lg border border-gray-200 bg-white p-4 dark:border-gray-700 dark:bg-gray-800';
const th = 'p-3';
const inputClass = 'w-full rounded-md border border-gray-300 px-3 py-2 text-sm dark:border-gray-600 dark:bg-gray-800';

const EXPIRY_LABEL: Record<string, string> = { hard_lock: 'Zaključavanje', safe_mode: 'Siguran režim' };
const KIND_LABEL: Record<string, string> = { on_prem: 'Na lokaciji klijenta', hosted: 'Hostovano' };
const PERIOD_LABEL: Record<string, string> = { month: 'mesečno', year: 'godišnje' };
const ROLE_LABEL: Record<ServiceTokenRole, string> = {
  product_publisher: 'Izdavač proizvoda',
  hosted_service: 'Hostovani servis',
};

// formatRsd renders Serbian grouping with an "RSD" suffix; another currency keeps the grouping, swaps the suffix.
const formatPrice = (minor: number, currency: string) => formatRsd(minor).replace(/ RSD$/, ` ${currency}`);

function Details({ product }: { product: Product }) {
  const rows: [string, string][] = [
    ['Ključ', product.key],
    ['Režim isteka', EXPIRY_LABEL[product.defaultExpiryMode] ?? product.defaultExpiryMode],
    ['Isporuka', product.deliveryKinds.map((k) => KIND_LABEL[k] ?? k).join(', ')],
    ['Zakup', `${product.leaseDays} dana`],
    ['Odlaganje', `${product.graceDays} dana`],
    ['Kreiran', formatDate(product.createdAt)],
  ];
  return (
    <dl className={`${card} grid gap-3 text-sm sm:grid-cols-2`}>
      {rows.map(([label, value]) => (
        <div key={label}>
          <dt className="text-gray-500 dark:text-gray-400">{label}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

function CatalogueCard({ catalogue }: { catalogue: Catalogue }) {
  return (
    <section className={card}>
      <h2 className="mb-2 text-lg font-semibold">Katalog</h2>
      <div className="grid gap-4 text-sm sm:grid-cols-2">
        <div>
          <h3 className="mb-1 font-medium">Moduli</h3>
          {catalogue.modules.length === 0 ? (
            <p className="text-gray-500">Manifest još nije objavljen.</p>
          ) : (
            <ul className="space-y-1">
              {catalogue.modules.map((m) => (
                <li key={m.key}>
                  {m.name} <span className="font-mono text-xs text-gray-500">{m.key}</span>
                  {m.core && <span className="ml-2 text-xs text-gray-500">osnovni</span>}
                  {m.deprecated && <span className="ml-2 text-xs text-amber-700">povučen</span>}
                  {m.dependsOn.length > 0 && (
                    <span className="ml-2 text-xs text-gray-500">zavisi od {m.dependsOn.join(', ')}</span>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
        <div>
          <h3 className="mb-1 font-medium">Tipovi limita</h3>
          {catalogue.limitTypes.length === 0 ? (
            <p className="text-gray-500">Nema tipova limita.</p>
          ) : (
            <ul className="space-y-1">
              {catalogue.limitTypes.map((l) => (
                <li key={l.key}>
                  {l.name}
                  {l.unit ? ` (${l.unit})` : ''}
                  {l.deprecated && <span className="ml-2 text-xs text-amber-700">povučen</span>}
                </li>
              ))}
            </ul>
          )}
          <h3 className="mb-1 mt-3 font-medium">Poslednji manifesti</h3>
          {catalogue.manifests.length === 0 ? (
            <p className="text-gray-500">Nema objavljenih manifesta.</p>
          ) : (
            <ul className="space-y-1">
              {catalogue.manifests.slice(0, 5).map((m) => (
                <li key={m.version}>
                  {m.version} <span className="text-xs text-gray-500">{formatDateTime(m.publishedAt)}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </section>
  );
}

function Plans({ productId, catalogue, canWrite, archived }: { productId: string; catalogue: Catalogue | undefined; canWrite: boolean; archived: boolean }) {
  const { data, isLoading, error, refetch } = usePlans(productId);
  const create = useCreatePlan(productId);
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState<Plan | null>(null);
  // An archived product takes no new plans (409 product_archived), so the button is not offered.
  const canCreate = canWrite && !archived && !!catalogue;

  return (
    <section className={card}>
      <div className="mb-2 flex items-center justify-between">
        <h2 className="text-lg font-semibold">Planovi</h2>
        {canCreate && !creating && !editing && (
          <button type="button" onClick={() => setCreating(true)} className="rounded bg-primary-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-primary-700">
            Novi plan
          </button>
        )}
      </div>
      {creating && catalogue && (
        <div className="mb-4">
          <PlanForm
            catalogue={catalogue}
            submitLabel="Sačuvaj"
            onSubmit={async (values) => {
              await create.mutateAsync(values);
              setCreating(false);
            }}
            onCancel={() => setCreating(false)}
          />
        </div>
      )}
      {editing && catalogue && (
        <div className="mb-4">
          <EditPlan key={editing.id} productId={productId} plan={editing} catalogue={catalogue} onDone={() => setEditing(null)} />
        </div>
      )}
      <DataState
        isLoading={isLoading}
        error={error}
        isEmpty={!data || data.items.length === 0}
        emptyMessage="Proizvod nema planova."
        onRetry={() => void refetch()}
      >
        {data && (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead className="text-gray-500 dark:text-gray-400">
                <tr>
                  <th scope="col" className={th}>Naziv</th>
                  <th scope="col" className={th}>Cena</th>
                  <th scope="col" className={th}>Moduli</th>
                  <th scope="col" className={th}>Probni dani</th>
                  <th scope="col" className={th}>Status</th>
                  <th scope="col" className={th}><span className="sr-only">Akcije</span></th>
                </tr>
              </thead>
              <tbody>
                {data.items.map((pl) => (
                  <tr key={pl.id} className="border-t border-gray-100 dark:border-gray-700">
                    <td className="p-3 font-medium">{pl.name}</td>
                    <td className="p-3">
                      {formatPrice(pl.priceMinor, pl.currency)} <span className="text-xs text-gray-500">{PERIOD_LABEL[pl.period] ?? pl.period}</span>
                    </td>
                    <td className="p-3">{pl.modules.length}</td>
                    <td className="p-3">{pl.trialDays}</td>
                    <td className="p-3">
                      <StatusBadge status={pl.active ? 'active' : 'archived'} />
                    </td>
                    <td className="p-3 text-right">
                      {canWrite && catalogue && (
                        <button
                          type="button"
                          aria-label={`Izmeni plan ${pl.name}`}
                          onClick={() => {
                            setCreating(false);
                            setEditing(pl);
                          }}
                          className="rounded-md border px-2 py-1 text-xs"
                        >
                          Izmeni
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            {data.nextCursor !== null && <p className="px-3 pb-3 text-xs text-gray-500">Prikazano je prvih {PLANS_LIMIT} planova.</p>}
          </div>
        )}
      </DataState>
    </section>
  );
}

function EditPlan({ productId, plan, catalogue, onDone }: { productId: string; plan: Plan; catalogue: Catalogue; onDone: () => void }) {
  const update = useUpdatePlan(productId, plan.id);
  return (
    <PlanForm
      catalogue={catalogue}
      initial={plan}
      submitLabel="Sačuvaj"
      onSubmit={async (values) => {
        await update.mutateAsync(values);
        onDone();
      }}
      onCancel={onDone}
    />
  );
}

function ServiceTokens({ productId }: { productId: string }) {
  const { data, isLoading, error, refetch } = useServiceTokens(productId);
  const actions = useServiceTokenActions(productId);
  const [draft, setDraft] = useState<{ role: ServiceTokenRole; name: string } | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [revoking, setRevoking] = useState<ServiceToken | null>(null);
  // The minted token lives only here and in OneTimeSecret; closing the dialog drops it.
  const [created, setCreated] = useState<CreatedServiceToken | null>(null);

  return (
    <section className={card}>
      <div className="mb-2 flex items-center justify-between">
        <h2 className="text-lg font-semibold">Servisni tokeni</h2>
        {!draft && (
          <button type="button" onClick={() => setDraft({ role: 'product_publisher', name: '' })} className="rounded bg-primary-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-primary-700">
            Novi token
          </button>
        )}
      </div>
      {draft && (
        <form
          noValidate
          className="mb-4 grid gap-4 rounded-lg border border-gray-200 p-4 sm:grid-cols-2 dark:border-gray-700"
          onSubmit={(e) => {
            e.preventDefault();
            if (!draft.name.trim()) return setFormError('Naziv tokena je obavezan.');
            setFormError(null);
            setConfirming(true);
          }}
        >
          <FormField label="Uloga">
            {(p) => (
              <select {...p} value={draft.role} onChange={(e) => setDraft({ ...draft, role: e.target.value as ServiceTokenRole })} className={inputClass}>
                {(Object.keys(ROLE_LABEL) as ServiceTokenRole[]).map((r) => (
                  <option key={r} value={r}>{ROLE_LABEL[r]}</option>
                ))}
              </select>
            )}
          </FormField>
          <FormField label="Naziv tokena" error={formError}>
            {(p) => <input {...p} value={draft.name} maxLength={100} onChange={(e) => setDraft({ ...draft, name: e.target.value })} className={inputClass} />}
          </FormField>
          <div className="flex justify-end gap-2 sm:col-span-2">
            <button type="button" onClick={() => { setDraft(null); setFormError(null); }} className="rounded-md border px-3 py-2 text-sm">
              Otkaži
            </button>
            <button type="submit" className="rounded-md bg-primary-600 px-4 py-2 text-sm font-medium text-white">
              Napravi token
            </button>
          </div>
        </form>
      )}
      <DataState isLoading={isLoading} error={error} isEmpty={!data || data.items.length === 0} emptyMessage="Proizvod nema servisnih tokena." onRetry={() => void refetch()}>
        {data && (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead className="text-gray-500 dark:text-gray-400">
                <tr>
                  <th scope="col" className={th}>Naziv</th>
                  <th scope="col" className={th}>Uloga</th>
                  <th scope="col" className={th}>Kreiran</th>
                  <th scope="col" className={th}>Status</th>
                  <th scope="col" className={th}><span className="sr-only">Akcije</span></th>
                </tr>
              </thead>
              <tbody>
                {data.items.map((t) => (
                  <tr key={t.id} className="border-t border-gray-100 dark:border-gray-700">
                    <td className="p-3 font-medium">{t.name}</td>
                    <td className="p-3">{ROLE_LABEL[t.role as ServiceTokenRole] ?? t.role}</td>
                    <td className="p-3">{formatDateTime(t.createdAt)}</td>
                    <td className="p-3">
                      <StatusBadge status={t.revokedAt ? 'revoked' : 'active'} />
                    </td>
                    <td className="p-3 text-right">
                      {!t.revokedAt && (
                        <button type="button" aria-label={`Opozovi token ${t.name}`} onClick={() => setRevoking(t)} className="rounded-md border border-red-300 px-2 py-1 text-xs text-red-700">
                          Opozovi
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </DataState>

      <FreshTotpDialog
        open={confirming && !!draft}
        title="Novi servisni token"
        onCancel={() => setConfirming(false)}
        onConfirm={async (totp) => {
          if (!draft) return;
          const result = await actions.create({ role: draft.role, name: draft.name.trim() }, totp);
          setCreated(result);
          setConfirming(false);
          setDraft(null);
        }}
      />
      {created && <OneTimeSecret key={created.id} value={created.token} label="Servisni token" onClose={() => setCreated(null)} />}
      <FreshTotpDialog
        open={!!revoking}
        title="Opoziv servisnog tokena"
        onCancel={() => setRevoking(null)}
        onConfirm={async (totp) => {
          if (!revoking) return;
          await actions.revoke(revoking.id, totp);
          setRevoking(null);
        }}
      />
    </section>
  );
}

export default function ProductDetailPage() {
  const { id } = useParams<{ id: string }>();
  const { data: me } = useMe();
  const { data: product, isLoading, error, refetch } = useProduct(id);
  const catalogue = useCatalogue(id);
  const update = useUpdateProduct(id);
  const [editing, setEditing] = useState(false);
  const [archiving, setArchiving] = useState(false);
  const [archiveError, setArchiveError] = useState<string | null>(null);
  const canWrite = can(me, 'product.write');

  return (
    <div className="space-y-6">
      <DataState isLoading={isLoading} error={error} isEmpty={!product} emptyMessage="Proizvod nije pronađen." onRetry={() => void refetch()}>
        {product && (
          <>
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-3">
                <h1 className="admin-heading text-2xl font-bold">{product.name}</h1>
                <StatusBadge status={product.status} />
              </div>
              {canWrite && !editing && (
                <div className="flex gap-2">
                  <button type="button" onClick={() => setEditing(true)} className="rounded-md border px-3 py-1.5 text-sm">
                    Izmeni
                  </button>
                  {product.status !== 'archived' && (
                    <button type="button" onClick={() => setArchiving(true)} className="rounded-md border border-red-300 px-3 py-1.5 text-sm text-red-700">
                      Arhiviraj
                    </button>
                  )}
                </div>
              )}
            </div>
            {archiveError && (
              <p role="alert" className="rounded-md border border-red-300 bg-red-50 p-3 text-sm text-red-800 dark:bg-red-900/30 dark:text-red-200">
                {archiveError}
              </p>
            )}
            {editing ? (
              <ProductForm
                initial={product}
                submitLabel="Sačuvaj"
                onSubmit={async (values) => {
                  await update.mutateAsync(values);
                  setEditing(false);
                }}
                onCancel={() => setEditing(false)}
              />
            ) : (
              <Details product={product} />
            )}
            {catalogue.data && <CatalogueCard catalogue={catalogue.data} />}
            {can(me, 'plan.read') && (
              <Plans productId={product.id} catalogue={catalogue.data} canWrite={can(me, 'plan.write')} archived={product.status === 'archived'} />
            )}
            {can(me, 'service_token.manage') && <ServiceTokens productId={product.id} />}
            <ConfirmDialog
              open={archiving}
              title="Arhiviranje proizvoda"
              message={`Proizvod „${product.name}“ više neće primati nove planove, pretplate, instalacije ni manifeste. Postojeći podaci ostaju vidljivi.`}
              confirmLabel="Potvrdi"
              onCancel={() => setArchiving(false)}
              onConfirm={async () => {
                setArchiveError(null);
                try {
                  await update.mutateAsync({ status: 'archived' });
                } catch (err) {
                  // Shown as received; the dialog closes either way so the message is not hidden behind it.
                  setArchiveError(err instanceof Error ? err.message : 'Došlo je do greške.');
                }
                setArchiving(false);
              }}
            />
          </>
        )}
      </DataState>
    </div>
  );
}
