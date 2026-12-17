'use client';

import { Suspense, useState } from 'react';
import Link from 'next/link';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import DataState from '@/components/DataState';
import Pagination from '@/components/Pagination';
import { ReleaseTargetDialog } from '@/components/ReleaseTargetDialog';
import StatusBadge from '@/components/StatusBadge';
import { GlassCard } from '@/components/glass/GlassCard';
import { useMe } from '@/hooks/useMe';
import { useProducts } from '@/hooks/useProducts';
import { useClearTarget, useReleaseTargets, useReleases } from '@/hooks/useReleases';
import { formatDateTime } from '@/lib/format';
import { can } from '@/lib/permissions';
import type { ReleaseTarget } from '@/lib/schemas';
import { statusLabel } from '@/lib/status-labels';

function ReleaseList({ productId }: { productId: string }) {
  // Page 1 has no cursor; the component is remounted (keyed on the product) when the product changes.
  const [cursors, setCursors] = useState<(string | undefined)[]>([undefined]);
  const cursor = cursors[cursors.length - 1];
  const { data, isLoading, error, refetch, isFetching } = useReleases(productId, cursor);

  return (
    <GlassCard as="section" className="table-card" aria-labelledby="releases-title">
      <h2 id="releases-title" className="card-title card-pad">
        Izdanja
      </h2>
      <DataState
        isLoading={isLoading}
        error={error}
        isEmpty={!data || data.items.length === 0}
        emptyMessage="Nema objavljenih izdanja."
        onRetry={() => void refetch()}
      >
        {data && (
          <div className="data-scroll">
            <table aria-label="Izdanja" className="data-table">
              <thead>
                <tr>
                  <th scope="col">Verzija</th>
                  <th scope="col">Kanal</th>
                  <th scope="col">Protokol</th>
                  <th scope="col">Artefakti</th>
                  <th scope="col">Objavljeno</th>
                </tr>
              </thead>
              <tbody>
                {data.items.map((r) => (
                  <tr key={r.id}>
                    <td className="font-medium">{r.version}</td>
                    <td>
                      <StatusBadge status={r.channel} />
                    </td>
                    <td>
                      {r.protocolMin}–{r.protocolMax}
                    </td>
                    <td>
                      <details>
                        <summary>{r.artifacts.length === 1 ? '1 artefakt' : `${r.artifacts.length} artefakata`}</summary>
                        <ul className="text-xs">
                          {r.artifacts.map((a) => (
                            <li key={a.name}>
                              <span className="font-medium">{a.name}</span> <span className="break-all">{a.ref}</span>{' '}
                              <code className="break-all">{a.digest}</code>
                            </li>
                          ))}
                        </ul>
                      </details>
                    </td>
                    <td>{formatDateTime(r.publishedAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </DataState>
      <Pagination
        label="Izdanja"
        nextCursor={data?.nextCursor ?? null}
        canGoBack={cursors.length > 1}
        isFetching={isFetching}
        onNext={(next) => setCursors((c) => [...c, next])}
        onPrevious={() => setCursors((c) => c.slice(0, -1))}
      />
    </GlassCard>
  );
}

function windowText(t: ReleaseTarget): string {
  if (!t.windowStart || !t.windowEnd) return 'Bilo kada';
  return `${t.windowStart.slice(0, 5)}–${t.windowEnd.slice(0, 5)} (${t.windowTz})`;
}

function TargetList({ productId, canTarget }: { productId: string; canTarget: boolean }) {
  const { data, isLoading, error, refetch } = useReleaseTargets(productId);
  const clear = useClearTarget();
  const [removing, setRemoving] = useState<ReleaseTarget | null>(null);
  const [removeError, setRemoveError] = useState<string | null>(null);

  return (
    <GlassCard as="section" className="table-card" aria-labelledby="targets-title">
      <h2 id="targets-title" className="card-title card-pad">
        Ciljne verzije
      </h2>
      {removeError && (
        <p role="alert" className="notice notice-danger">
          {removeError}
        </p>
      )}
      <DataState
        isLoading={isLoading}
        error={error}
        isEmpty={!data || data.items.length === 0}
        emptyMessage="Nijedna ciljna verzija nije postavljena."
        onRetry={() => void refetch()}
      >
        {data && (
          <div className="data-scroll">
            <table aria-label="Ciljne verzije" className="data-table">
              <thead>
                <tr>
                  <th scope="col">Za</th>
                  <th scope="col">Verzija</th>
                  <th scope="col">Prozor</th>
                  <th scope="col">Izmenjeno</th>
                  {canTarget && (
                    <th scope="col">
                      <span className="sr-only">Radnje</span>
                    </th>
                  )}
                </tr>
              </thead>
              <tbody>
                {data.items.map((t) => (
                  <tr key={t.id}>
                    <td>
                      {t.installationId ? (
                        <Link href={`/installations/${t.installationId}`} className="link-accent">
                          {t.installationName ?? t.installationId}
                        </Link>
                      ) : (
                        `Kanal: ${statusLabel(t.channel)}`
                      )}
                    </td>
                    <td className="font-medium">{t.version}</td>
                    <td>{windowText(t)}</td>
                    <td>{formatDateTime(t.updatedAt)}</td>
                    {canTarget && (
                      <td>
                        <button
                          type="button"
                          onClick={() => {
                            setRemoveError(null);
                            setRemoving(t);
                          }}
                          className="btn-glass btn-glass-outline-danger btn-sm"
                        >
                          Ukloni
                        </button>
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </DataState>
      <ConfirmDialog
        open={removing !== null}
        title="Uklanjanje ciljne verzije"
        message={
          removing
            ? `Ciljna verzija ${removing.version} više neće biti ponuđena (${removing.installationId ? (removing.installationName ?? 'instalacija') : `kanal ${statusLabel(removing.channel)}`}).`
            : ''
        }
        confirmLabel="Ukloni"
        onCancel={() => setRemoving(null)}
        onConfirm={async () => {
          if (!removing) return;
          try {
            await clear.mutateAsync(removing.id);
          } catch (err) {
            // Shown on the page; the dialog closes either way so the message is not hidden behind it.
            setRemoveError(err instanceof Error ? err.message : 'Ciljna verzija nije uklonjena.');
          }
          setRemoving(null);
        }}
      />
    </GlassCard>
  );
}

function ReleasesView() {
  const params = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const { data: me } = useMe();
  const products = useProducts('active');
  const [targeting, setTargeting] = useState(false);

  // The product lives in the URL; with none chosen the first active product is shown.
  const productId = params.get('productId') || products.data?.items[0]?.id || '';
  const canTarget = can(me, 'release.target');

  function setProduct(value: string) {
    const next = new URLSearchParams(params.toString());
    if (value) next.set('productId', value);
    else next.delete('productId');
    const query = next.toString();
    router.replace(query ? `${pathname}?${query}` : pathname);
  }

  return (
    <div className="space-y-4">
      <div className="toolbar">
        <label className="text-sm">
          <span className="field-label">Proizvod</span>
          <select value={productId} onChange={(e) => setProduct(e.target.value)} className="glass-input glass-input-inline">
            {products.data?.items.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </label>
        {canTarget && (
          <button type="button" onClick={() => setTargeting(true)} disabled={!productId} className="btn-glass btn-glass-primary">
            Postavi ciljnu verziju
          </button>
        )}
      </div>
      {productId ? (
        <>
          <TargetList key={`t-${productId}`} productId={productId} canTarget={canTarget} />
          <ReleaseList key={`r-${productId}`} productId={productId} />
        </>
      ) : (
        <DataState isLoading={products.isLoading} error={products.error} isEmpty emptyMessage="Nema proizvoda." onRetry={() => void products.refetch()}>
          {null}
        </DataState>
      )}
      {targeting && productId && <ReleaseTargetDialog productId={productId} onClose={() => setTargeting(false)} />}
    </div>
  );
}

export default function ReleasesPage() {
  return (
    <div className="page">
      <h1 className="page-title-sr">Izdanja i ciljne verzije</h1>
      {/* useSearchParams needs a Suspense boundary for static rendering at build time. */}
      <Suspense fallback={null}>
        <ReleasesView />
      </Suspense>
    </div>
  );
}
