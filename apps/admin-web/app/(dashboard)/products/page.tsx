'use client';

import { Suspense, useState } from 'react';
import Link from 'next/link';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import DataState from '@/components/DataState';
import Pagination from '@/components/Pagination';
import ProductForm from '@/components/ProductForm';
import StatusBadge from '@/components/StatusBadge';
import { useCreateProduct, useProducts, type ProductStatusFilter } from '@/hooks/useProducts';
import { useMe } from '@/hooks/useMe';
import { formatDate } from '@/lib/format';
import { can } from '@/lib/permissions';
import { GlassCard } from '@/components/glass/GlassCard';

const KIND_LABEL: Record<string, string> = { on_prem: 'Na lokaciji', hosted: 'Hostovano' };

function ProductList({ status }: { status: ProductStatusFilter }) {
  // Page 1 has no cursor; the component is remounted (keyed on the filter) when the filter changes, which resets this history.
  const [cursors, setCursors] = useState<(string | undefined)[]>([undefined]);
  const cursor = cursors[cursors.length - 1];
  const { data, isLoading, error, refetch, isFetching } = useProducts(status, cursor, { table: true });

  return (
    <GlassCard className="table-card">
      <DataState
        isLoading={isLoading}
        error={error}
        isEmpty={!data || data.items.length === 0}
        emptyMessage="Nema proizvoda za izabrani filter."
        onRetry={() => void refetch()}
      >
        {data && (
          <div className="data-scroll">
            <table className="data-table">
              <thead>
                <tr>
                  <th scope="col">Naziv</th>
                  <th scope="col">Ključ</th>
                  <th scope="col">Isporuka</th>
                  <th scope="col">Status</th>
                  <th scope="col">Kreiran</th>
                </tr>
              </thead>
              <tbody>
                {data.items.map((p) => (
                  <tr key={p.id}>
                    <td className="font-medium">
                      <Link href={`/products/${p.id}`} className="link-accent">
                        {p.name}
                      </Link>
                    </td>
                    <td className="font-mono text-xs">{p.key}</td>
                    <td>{p.deliveryKinds.map((k) => KIND_LABEL[k] ?? k).join(', ')}</td>
                    <td>
                      <StatusBadge status={p.status} />
                    </td>
                    <td>{formatDate(p.createdAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </DataState>
      <Pagination
        label="Proizvodi"
        nextCursor={data?.nextCursor ?? null}
        canGoBack={cursors.length > 1}
        isFetching={isFetching}
        onNext={(next) => setCursors((c) => [...c, next])}
        onPrevious={() => setCursors((c) => c.slice(0, -1))}
      />
    </GlassCard>
  );
}

function ProductsView() {
  const params = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const { data: me } = useMe();
  const create = useCreateProduct();
  const [creating, setCreating] = useState(false);

  // The filter lives in the URL so a link to a filtered view works. Anything but the two known values means "all".
  const raw = params.get('status');
  const status: ProductStatusFilter = raw === 'active' || raw === 'archived' ? raw : '';

  function setStatus(next: string) {
    router.replace(next ? `${pathname}?status=${next}` : pathname);
  }

  return (
    <div className="space-y-4">
      <div className="toolbar">
        <label className="text-sm">
          <span className="field-label">Status</span>
          <select value={status} onChange={(e) => setStatus(e.target.value)} className="glass-input glass-input-inline">
            <option value="">Svi</option>
            <option value="active">Aktivni</option>
            <option value="archived">Arhivirani</option>
          </select>
        </label>
        {can(me, 'product.write') && !creating && (
          <button type="button" onClick={() => setCreating(true)} className="btn-glass-primary">
            Novi proizvod
          </button>
        )}
      </div>
      {creating && (
        <ProductForm
          submitLabel="Sačuvaj"
          onSubmit={async (values) => {
            await create.mutateAsync(values);
            setCreating(false);
          }}
          onCancel={() => setCreating(false)}
        />
      )}
      <ProductList key={status} status={status} />
    </div>
  );
}

export default function ProductsPage() {
  return (
    <div className="page">
      <h1 className="page-title-sr">Proizvodi</h1>
      {/* useSearchParams needs a Suspense boundary for static rendering at build time. */}
      <Suspense fallback={null}>
        <ProductsView />
      </Suspense>
    </div>
  );
}
