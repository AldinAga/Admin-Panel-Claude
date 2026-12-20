'use client';

import { useState, type ReactNode } from 'react';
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
import { EXPIRY_HELP } from '@/lib/status-labels';
import type { Catalogue, CreatedServiceToken, Plan, Product, ServiceToken } from '@/lib/schemas';
import { inputClass } from '@/components/ModalShell';
import { GlassCard } from '@/components/glass/GlassCard';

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
  const rows: [string, ReactNode][] = [
    ['Ključ', product.key],
    [
      'Režim isteka',
      <>
        {EXPIRY_LABEL[product.defaultExpiryMode] ?? product.defaultExpiryMode}
        {EXPIRY_HELP[product.defaultExpiryMode] && <span className="mt-1 block text-xs font-normal text-soft">{EXPIRY_HELP[product.defaultExpiryMode]}</span>}
      </>,
    ],
    ['Isporuka', product.deliveryKinds.map((k) => KIND_LABEL[k] ?? k).join(', ')],
    ['Zakup', `${product.leaseDays} dana`],
    ['Odlaganje', `${product.graceDays} dana`],
    ['Kreiran', formatDate(product.createdAt)],
  ];
  return (
    <GlassCard as="dl" className="card-pad detail-list sm:grid-cols-2">
      {rows.map(([label, value]) => (
        <div key={label}>
          <dt>{label}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </GlassCard>
  );
}

function CatalogueCard({ catalogue }: { catalogue: Catalogue }) {
  return (
    <GlassCard as="section" className="card-pad">
      <h2 className="card-title">Katalog</h2>
      <div className="grid gap-4 text-sm sm:grid-cols-2">
        <div>
          <h3 className="mb-1 font-medium">Moduli</h3>
          {catalogue.modules.length === 0 ? (
            <p className="text-soft">
              Manifest još nije objavljen. Njega objavljuje proizvod (CI) servisnim tokenom uloge „Izdavač proizvoda“; napravite token
              niže na ovoj stranici. Dok manifesta nema, ne mogu se praviti planovi sa modulima.
            </p>
          ) : (
            <ul className="space-y-1">
              {catalogue.modules.map((m) => (
                <li key={m.key}>
                  {m.name} <span className="font-mono text-xs text-soft">{m.key}</span>
                  {m.core && <span className="ml-2 text-xs text-soft">osnovni</span>}
                  {m.deprecated && <span className="ml-2 text-xs text-warn-strong">povučen</span>}
                  {m.dependsOn.length > 0 && <span className="ml-2 text-xs text-soft">zavisi od {m.dependsOn.join(', ')}</span>}
                </li>
              ))}
            </ul>
          )}
        </div>
        <div>
          <h3 className="mb-1 font-medium">Tipovi limita</h3>
          {catalogue.limitTypes.length === 0 ? (
            <p className="text-soft">Nema tipova limita.</p>
          ) : (
            <ul className="space-y-1">
              {catalogue.limitTypes.map((l) => (
                <li key={l.key}>
                  {l.name}
                  {l.unit ? ` (${l.unit})` : ''}
                  {l.deprecated && <span className="ml-2 text-xs text-warn-strong">povučen</span>}
                </li>
              ))}
            </ul>
          )}
          <h3 className="mb-1 mt-3 font-medium">Poslednji manifesti</h3>
          {catalogue.manifests.length === 0 ? (
            <p className="text-soft">Nema objavljenih manifesta.</p>
          ) : (
            <ul className="space-y-1">
              {catalogue.manifests.slice(0, 5).map((m) => (
                <li key={m.version}>
                  {m.version} <span className="text-xs text-soft">{formatDateTime(m.publishedAt)}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </GlassCard>
  );
}

function Plans({
  productId,
  catalogue,
  canWrite,
  archived,
}: {
  productId: string;
  catalogue: Catalogue | undefined;
  canWrite: boolean;
  archived: boolean;
}) {
  const { data, isLoading, error, refetch } = usePlans(productId);
  const create = useCreatePlan(productId);
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState<Plan | null>(null);
  // An archived product takes no new plans (409 product_archived), so the button is not offered.
  const canCreate = canWrite && !archived && !!catalogue;

  return (
    <GlassCard as="section" className="card-pad">
      <div className="card-head">
        <h2 className="card-title">Planovi</h2>
        {canCreate && !creating && !editing && (
          <button type="button" onClick={() => setCreating(true)} className="btn-glass-primary btn-sm">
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
        emptyMessage={
          canCreate
            ? 'Proizvod nema planova. Napravite prvi dugmetom Novi plan; bez plana klijent ne može dobiti pretplatu.'
            : 'Proizvod nema planova. Plan pravi operator sa pravom za planove, a bez njega klijent ne može dobiti pretplatu.'
        }
        onRetry={() => void refetch()}
      >
        {data && (
          <div className="data-scroll">
            <table className="data-table">
              <thead>
                <tr>
                  <th scope="col">Naziv</th>
                  <th scope="col">Cena</th>
                  <th scope="col">Moduli</th>
                  <th scope="col">Probni dani</th>
                  <th scope="col">Status</th>
                  <th scope="col">
                    <span className="sr-only">Akcije</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {data.items.map((pl) => (
                  <tr key={pl.id}>
                    <td className="font-medium">{pl.name}</td>
                    <td>
                      {formatPrice(pl.priceMinor, pl.currency)}{' '}
                      <span className="text-xs text-soft">{PERIOD_LABEL[pl.period] ?? pl.period}</span>
                    </td>
                    <td>{pl.modules.length}</td>
                    <td>{pl.trialDays}</td>
                    <td>
                      <StatusBadge status={pl.active ? 'active' : 'archived'} />
                    </td>
                    <td className="text-right">
                      {canWrite && catalogue && (
                        <button
                          type="button"
                          aria-label={`Izmeni plan ${pl.name}`}
                          onClick={() => {
                            setCreating(false);
                            setEditing(pl);
                          }}
                          className="btn-glass btn-sm"
                        >
                          Izmeni
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            {data.nextCursor !== null && <p className="table-note">Prikazano je prvih {PLANS_LIMIT} planova.</p>}
          </div>
        )}
      </DataState>
    </GlassCard>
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
    <GlassCard as="section" className="card-pad">
      <div className="card-head">
        <h2 className="card-title">Servisni tokeni</h2>
        {!draft && (
          <button type="button" onClick={() => setDraft({ role: 'product_publisher', name: '' })} className="btn-glass-primary btn-sm">
            Novi token
          </button>
        )}
      </div>
      {draft && (
        <form
          noValidate
          className="inset-panel mb-4 grid gap-4 sm:grid-cols-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (!draft.name.trim()) return setFormError('Naziv tokena je obavezan.');
            setFormError(null);
            setConfirming(true);
          }}
        >
          <FormField label="Uloga">
            {(p) => (
              <select
                {...p}
                value={draft.role}
                onChange={(e) => setDraft({ ...draft, role: e.target.value as ServiceTokenRole })}
                className={inputClass}
              >
                {(Object.keys(ROLE_LABEL) as ServiceTokenRole[]).map((r) => (
                  <option key={r} value={r}>
                    {ROLE_LABEL[r]}
                  </option>
                ))}
              </select>
            )}
          </FormField>
          <FormField label="Naziv tokena" error={formError}>
            {(p) => (
              <input
                {...p}
                value={draft.name}
                maxLength={100}
                onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                className={inputClass}
              />
            )}
          </FormField>
          <div className="flex justify-end gap-2 sm:col-span-2">
            <button
              type="button"
              onClick={() => {
                setDraft(null);
                setFormError(null);
              }}
              className="btn-glass"
            >
              Otkaži
            </button>
            <button type="submit" className="btn-glass-primary">
              Napravi token
            </button>
          </div>
        </form>
      )}
      <DataState
        isLoading={isLoading}
        error={error}
        isEmpty={!data || data.items.length === 0}
        emptyMessage="Proizvod nema servisnih tokena."
        onRetry={() => void refetch()}
      >
        {data && (
          <div className="data-scroll">
            <table className="data-table">
              <thead>
                <tr>
                  <th scope="col">Naziv</th>
                  <th scope="col">Uloga</th>
                  <th scope="col">Kreiran</th>
                  <th scope="col">Status</th>
                  <th scope="col">
                    <span className="sr-only">Akcije</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {data.items.map((t) => (
                  <tr key={t.id}>
                    <td className="font-medium">{t.name}</td>
                    <td>{ROLE_LABEL[t.role as ServiceTokenRole] ?? t.role}</td>
                    <td>{formatDateTime(t.createdAt)}</td>
                    <td>
                      <StatusBadge status={t.revokedAt ? 'revoked' : 'active'} />
                    </td>
                    <td className="text-right">
                      {!t.revokedAt && (
                        <button
                          type="button"
                          aria-label={`Opozovi token ${t.name}`}
                          onClick={() => setRevoking(t)}
                          className="btn-glass btn-glass-outline-danger btn-sm"
                        >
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
    </GlassCard>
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
    <div className="page">
      {/* The record's own h1 (its name) exists only once loaded; until then, and on error, a hidden one keeps the outline. */}
      {!product && <h1 className="page-title-sr">Proizvod</h1>}
      <DataState
        isLoading={isLoading}
        error={error}
        isEmpty={!product}
        emptyMessage="Proizvod nije pronađen."
        onRetry={() => void refetch()}
      >
        {product && (
          <>
            <div className="page-head">
              <div className="flex items-center gap-3">
                <h1 className="page-title">{product.name}</h1>
                <StatusBadge status={product.status} />
              </div>
              {canWrite && !editing && (
                <div className="flex gap-2">
                  <button type="button" onClick={() => setEditing(true)} className="btn-glass btn-sm">
                    Izmeni
                  </button>
                  {product.status !== 'archived' && (
                    <button type="button" onClick={() => setArchiving(true)} className="btn-glass btn-glass-outline-danger btn-sm">
                      Arhiviraj
                    </button>
                  )}
                </div>
              )}
            </div>
            {archiveError && (
              <p role="alert" className="notice notice-danger">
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
              <Plans
                productId={product.id}
                catalogue={catalogue.data}
                canWrite={can(me, 'plan.write')}
                archived={product.status === 'archived'}
              />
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
