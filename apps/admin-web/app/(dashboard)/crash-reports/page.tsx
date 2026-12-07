'use client';

import { Suspense, useState, type FormEvent } from 'react';
import Link from 'next/link';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import DataState from '@/components/DataState';
import Pagination from '@/components/Pagination';
import { GlassCard } from '@/components/glass/GlassCard';
import { useCrashReports, type CrashReportFilters } from '@/hooks/useCrashReports';
import { useProducts } from '@/hooks/useProducts';
import { formatDateTime } from '@/lib/format';

const MESSAGE_CUT = 120;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const cut = (s: string) => (s.length > MESSAGE_CUT ? `${s.slice(0, MESSAGE_CUT)}…` : s);

function CrashList({ filters }: { filters: CrashReportFilters }) {
  const [cursors, setCursors] = useState<(string | undefined)[]>([undefined]);
  const cursor = cursors[cursors.length - 1];
  const { data, isLoading, error, refetch, isFetching } = useCrashReports(filters, cursor);

  return (
    <GlassCard className="table-card">
      <DataState
        isLoading={isLoading}
        error={error}
        isEmpty={!data || data.items.length === 0}
        emptyMessage="Nema prijava pada za izabrane filtere."
        onRetry={() => void refetch()}
      >
        {data && (
          <div className="data-scroll">
            <table aria-label="Prijave pada" className="data-table">
              <thead>
                <tr>
                  <th scope="col">Vreme</th>
                  <th scope="col">Instalacija</th>
                  <th scope="col">Klijent</th>
                  <th scope="col">Proizvod</th>
                  <th scope="col">Verzija</th>
                  <th scope="col">Poruka</th>
                </tr>
              </thead>
              <tbody>
                {data.items.map((c) => (
                  <tr key={c.id}>
                    <td>
                      <Link href={`/crash-reports/${c.id}`} className="link-accent">
                        {formatDateTime(c.occurredAt)}
                      </Link>
                    </td>
                    <td>
                      <Link href={`/installations/${c.installationId}`} className="link-accent">
                        {c.installationName}
                      </Link>
                    </td>
                    <td>{c.clientName}</td>
                    <td>{c.product}</td>
                    <td>{c.version}</td>
                    <td>{cut(c.message)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </DataState>
      <Pagination
        label="Prijave pada"
        nextCursor={data?.nextCursor ?? null}
        canGoBack={cursors.length > 1}
        isFetching={isFetching}
        onNext={(next) => setCursors((c) => [...c, next])}
        onPrevious={() => setCursors((c) => c.slice(0, -1))}
      />
    </GlassCard>
  );
}

function CrashReportsView() {
  const params = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const products = useProducts('');
  const [installationDraft, setInstallationDraft] = useState(params.get('installationId') ?? '');
  const [installationError, setInstallationError] = useState<string | null>(null);

  const filters: CrashReportFilters = {
    productId: params.get('productId') ?? '',
    installationId: params.get('installationId') ?? '',
  };

  function setFilter(key: keyof CrashReportFilters, value: string) {
    const next = new URLSearchParams(params.toString());
    if (value) next.set(key, value);
    else next.delete(key);
    const query = next.toString();
    router.replace(query ? `${pathname}?${query}` : pathname);
  }

  function applyInstallation(event: FormEvent) {
    event.preventDefault();
    const value = installationDraft.trim();
    // A malformed id would only come back as a 400 from the API.
    if (value && !UUID.test(value)) return setInstallationError('Unesite ispravan ID instalacije.');
    setInstallationError(null);
    setFilter('installationId', value);
  }

  return (
    <div className="space-y-4">
      <div className="toolbar">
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
        <form onSubmit={applyInstallation} className="flex items-end gap-2">
          <label className="text-sm">
            <span className="field-label">ID instalacije</span>
            <input
              value={installationDraft}
              onChange={(e) => setInstallationDraft(e.target.value)}
              aria-invalid={installationError ? true : undefined}
              className="glass-input glass-input-inline"
            />
          </label>
          <button type="submit" className="btn-glass btn-sm">
            Primeni
          </button>
        </form>
        {installationError && (
          <p role="alert" className="text-sm text-error">
            {installationError}
          </p>
        )}
      </div>
      <CrashList key={`${filters.productId}|${filters.installationId}`} filters={filters} />
    </div>
  );
}

export default function CrashReportsPage() {
  return (
    <div className="page">
      <h1 className="page-title-sr">Prijave pada</h1>
      {/* useSearchParams needs a Suspense boundary for static rendering at build time. */}
      <Suspense fallback={null}>
        <CrashReportsView />
      </Suspense>
    </div>
  );
}
