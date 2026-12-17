'use client';

import { Suspense, useState } from 'react';
import Link from 'next/link';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import DataState from '@/components/DataState';
import Pagination from '@/components/Pagination';
import StatusBadge from '@/components/StatusBadge';
import { GlassCard } from '@/components/glass/GlassCard';
import { useFleet, type FleetFilters, type FleetState, type FleetWarning } from '@/hooks/useFleet';
import { useProducts } from '@/hooks/useProducts';
import { formatDateTime, formatRelative } from '@/lib/format';
import { statusLabel } from '@/lib/status-labels';

const WARNINGS: FleetWarning[] = ['silent', 'stale_backup', 'old_version', 'lease_expiring'];

function FleetList({ filters }: { filters: FleetFilters }) {
  // Page 1 has no cursor; the component is remounted (keyed on the filters) when a filter changes, which resets this history.
  const [cursors, setCursors] = useState<(string | undefined)[]>([undefined]);
  const cursor = cursors[cursors.length - 1];
  const { data, isLoading, error, refetch, isFetching } = useFleet(filters, cursor);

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
            <table aria-label="Flota instalacija" className="data-table">
              <thead>
                <tr>
                  <th scope="col">Instalacija</th>
                  <th scope="col">Klijent</th>
                  <th scope="col">Proizvod</th>
                  <th scope="col">Verzija</th>
                  <th scope="col">Kanal</th>
                  <th scope="col">Poslednji signal</th>
                  <th scope="col">Poslednji backup</th>
                  <th scope="col">Upozorenja</th>
                </tr>
              </thead>
              <tbody>
                {data.items.map((f) => (
                  <tr key={f.installationId}>
                    <td className="font-medium">
                      <Link href={`/installations/${f.installationId}`} className="link-accent">
                        {f.name}
                      </Link>
                    </td>
                    <td>
                      <Link href={`/clients/${f.clientId}`} className="link-accent">
                        {f.clientName}
                      </Link>
                    </td>
                    <td>{f.productKey}</td>
                    <td>{f.version ?? '—'}</td>
                    <td>{statusLabel(f.releaseChannel)}</td>
                    <td title={formatDateTime(f.lastHeartbeatAt)}>{formatRelative(f.lastHeartbeatAt)}</td>
                    <td title={formatDateTime(f.lastBackupAt)}>{formatRelative(f.lastBackupAt)}</td>
                    <td>
                      {f.warnings.length === 0 ? (
                        '—'
                      ) : (
                        <span className="flex flex-wrap gap-1">
                          {f.warnings.map((w) => (
                            <StatusBadge key={w} status={w} />
                          ))}
                        </span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </DataState>
      <Pagination
        label="Flota"
        nextCursor={data?.nextCursor ?? null}
        canGoBack={cursors.length > 1}
        isFetching={isFetching}
        onNext={(next) => setCursors((c) => [...c, next])}
        onPrevious={() => setCursors((c) => c.slice(0, -1))}
      />
    </GlassCard>
  );
}

function FleetView() {
  const params = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const products = useProducts('');

  // The filters live in the URL so a link (the dashboard banner's) works. Anything unknown means "no filter".
  const rawState = params.get('state');
  const rawWarning = params.get('warning');
  const filters: FleetFilters = {
    productId: params.get('productId') ?? '',
    state: rawState === 'silent' || rawState === 'ok' ? rawState : 'all',
    warning: WARNINGS.includes(rawWarning as FleetWarning) ? (rawWarning as FleetWarning) : '',
  };

  function setFilter(key: keyof FleetFilters, value: string) {
    const next = new URLSearchParams(params.toString());
    if (value && value !== 'all') next.set(key, value);
    else next.delete(key);
    const query = next.toString();
    router.replace(query ? `${pathname}?${query}` : pathname);
  }

  return (
    <div className="space-y-4">
      <div className="toolbar toolbar-start">
        <label className="text-sm">
          <span className="field-label">Proizvod</span>
          <select
            value={filters.productId}
            onChange={(e) => setFilter('productId', e.target.value)}
            className="glass-input glass-input-inline"
          >
            <option value="">Svi</option>
            {products.data?.items.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </label>
        <label className="text-sm">
          <span className="field-label">Stanje</span>
          <select
            value={filters.state}
            onChange={(e) => setFilter('state', e.target.value as FleetState)}
            className="glass-input glass-input-inline"
          >
            <option value="all">Sve</option>
            <option value="silent">Utihnule</option>
            <option value="ok">U redu</option>
          </select>
        </label>
        <label className="text-sm">
          <span className="field-label">Upozorenje</span>
          <select
            value={filters.warning}
            onChange={(e) => setFilter('warning', e.target.value)}
            className="glass-input glass-input-inline"
          >
            <option value="">Sva</option>
            {WARNINGS.map((w) => (
              <option key={w} value={w}>
                {statusLabel(w)}
              </option>
            ))}
          </select>
        </label>
      </div>
      <FleetList key={`${filters.productId}|${filters.state}|${filters.warning}`} filters={filters} />
    </div>
  );
}

export default function FleetPage() {
  return (
    <div className="page">
      <h1 className="page-title-sr">Flota instalacija</h1>
      {/* useSearchParams needs a Suspense boundary for static rendering at build time. */}
      <Suspense fallback={null}>
        <FleetView />
      </Suspense>
    </div>
  );
}
