'use client';

import { Suspense, useState } from 'react';
import Link from 'next/link';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import DataState from '@/components/DataState';
import LicenceStateBadge, { LICENCE_STATE_LABEL } from '@/components/LicenceStateBadge';
import Pagination from '@/components/Pagination';
import StatusBadge from '@/components/StatusBadge';
import { GlassCard } from '@/components/glass/GlassCard';
import { useInstallationList, type InstallationFilters } from '@/hooks/useInstallations';
import { useProducts } from '@/hooks/useProducts';
import { formatDateTime } from '@/lib/format';

const STATUSES = ['pending', 'active', 'revoked'];
const LICENCE_FILTERS = ['valid', 'grace', 'expired', 'locked', 'none'];

function InstallationTable({ filters }: { filters: InstallationFilters }) {
  // Page 1 has no cursor; the component is remounted (keyed on the filters) when they change, which resets this history.
  const [cursors, setCursors] = useState<(string | undefined)[]>([undefined]);
  const cursor = cursors[cursors.length - 1];
  const { data, isLoading, error, refetch, isFetching } = useInstallationList(filters, cursor);

  return (
    <GlassCard className="table-card">
      <DataState
        isLoading={isLoading}
        error={error}
        isEmpty={!data || data.items.length === 0}
        emptyMessage="Nema instalacija za izabrane filtere."
        onRetry={() => void refetch()}
      >
        {data && (
          <div className="data-scroll">
            <table className="data-table" aria-label="Instalacije">
              <thead>
                <tr>
                  <th scope="col">Instalacija</th>
                  <th scope="col">Klijent</th>
                  <th scope="col">Proizvod</th>
                  <th scope="col">Status</th>
                  <th scope="col">Licenca</th>
                  <th scope="col">Važi do</th>
                  <th scope="col">Poslednji signal</th>
                </tr>
              </thead>
              <tbody>
                {data.items.map((i) => (
                  <tr key={i.id}>
                    <td className="font-medium">
                      <Link href={`/installations/${i.id}`} className="link-accent">
                        {i.name ?? i.id}
                      </Link>
                    </td>
                    <td>
                      <Link href={`/clients/${i.clientId}`} className="link-accent">
                        {i.clientName}
                      </Link>
                    </td>
                    <td>{i.productKey}</td>
                    <td>
                      <StatusBadge status={i.status} />
                    </td>
                    <td title={i.licenceCause ?? undefined}>
                      <LicenceStateBadge state={i.licenceState} />
                    </td>
                    <td>{formatDateTime(i.latestValidUntil)}</td>
                    <td>{formatDateTime(i.lastHeartbeatAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </DataState>
      <Pagination
        label="Instalacije"
        nextCursor={data?.nextCursor ?? null}
        canGoBack={cursors.length > 1}
        isFetching={isFetching}
        onNext={(next) => setCursors((c) => [...c, next])}
        onPrevious={() => setCursors((c) => c.slice(0, -1))}
      />
    </GlassCard>
  );
}

function InstallationsView() {
  const params = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const products = useProducts('');

  // The filters live in the URL so a link to a filtered view works. Unknown values mean "all".
  const raw = (name: string) => params.get(name) ?? '';
  const filters: InstallationFilters = {
    status: STATUSES.includes(raw('status')) ? raw('status') : '',
    licenceState: LICENCE_FILTERS.includes(raw('licenceState')) ? raw('licenceState') : '',
    productId: raw('productId'),
    clientId: raw('clientId'),
  };

  function set(name: keyof InstallationFilters, value: string) {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries({ ...filters, [name]: value })) if (v) q.set(k, v);
    const s = q.toString();
    router.replace(s ? `${pathname}?${s}` : pathname);
  }

  return (
    <div className="space-y-4">
      <div className="toolbar" role="group" aria-label="Filteri instalacija">
        <label className="text-sm">
          <span className="field-label">Status</span>
          <select value={filters.status} onChange={(e) => set('status', e.target.value)} className="glass-input glass-input-inline">
            <option value="">Svi</option>
            <option value="pending">Na čekanju</option>
            <option value="active">Aktivne</option>
            <option value="revoked">Opozvane</option>
          </select>
        </label>
        <label className="text-sm">
          <span className="field-label">Proizvod</span>
          <select value={filters.productId} onChange={(e) => set('productId', e.target.value)} className="glass-input glass-input-inline">
            <option value="">Svi</option>
            {products.data?.items.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </label>
        <label className="text-sm">
          <span className="field-label">Stanje licence</span>
          <select value={filters.licenceState} onChange={(e) => set('licenceState', e.target.value)} className="glass-input glass-input-inline">
            <option value="">Sva</option>
            {Object.entries(LICENCE_STATE_LABEL).map(([key, { label }]) => (
              <option key={key} value={key}>
                {label}
              </option>
            ))}
            <option value="none">Bez licence</option>
          </select>
        </label>
        {filters.clientId && (
          <button type="button" onClick={() => set('clientId', '')} className="btn-glass btn-sm">
            Prikaži sve klijente
          </button>
        )}
      </div>
      <InstallationTable key={JSON.stringify(filters)} filters={filters} />
    </div>
  );
}

export default function InstallationsPage() {
  return (
    <div className="page">
      <h1 className="page-title-sr">Instalacije</h1>
      {/* useSearchParams needs a Suspense boundary for static rendering at build time. */}
      <Suspense fallback={null}>
        <InstallationsView />
      </Suspense>
    </div>
  );
}
