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

const KIND_LABEL: Record<string, string> = { on_prem: 'Na lokaciji', hosted: 'Hostovano' };

function ProductList({ status }: { status: ProductStatusFilter }) {
  // Page 1 has no cursor; the component is remounted (keyed on the filter) when the filter changes, which resets this history.
  const [cursors, setCursors] = useState<(string | undefined)[]>([undefined]);
  const cursor = cursors[cursors.length - 1];
  const { data, isLoading, error, refetch, isFetching } = useProducts(status, cursor);

  return (
    <div className="rounded-lg border border-gray-200 bg-white dark:border-gray-700 dark:bg-gray-800">
      <DataState
        isLoading={isLoading}
        error={error}
        isEmpty={!data || data.items.length === 0}
        emptyMessage="Nema proizvoda za izabrani filter."
        onRetry={() => void refetch()}
      >
        {data && (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead className="text-gray-500 dark:text-gray-400">
                <tr>
                  <th scope="col" className="p-3">Naziv</th>
                  <th scope="col" className="p-3">Ključ</th>
                  <th scope="col" className="p-3">Isporuka</th>
                  <th scope="col" className="p-3">Status</th>
                  <th scope="col" className="p-3">Kreiran</th>
                </tr>
              </thead>
              <tbody>
                {data.items.map((p) => (
                  <tr key={p.id} className="border-t border-gray-100 dark:border-gray-700">
                    <td className="p-3 font-medium">
                      <Link href={`/products/${p.id}`} className="text-primary-600 hover:underline">
                        {p.name}
                      </Link>
                    </td>
                    <td className="p-3 font-mono text-xs">{p.key}</td>
                    <td className="p-3">{p.deliveryKinds.map((k) => KIND_LABEL[k] ?? k).join(', ')}</td>
                    <td className="p-3">
                      <StatusBadge status={p.status} />
                    </td>
                    <td className="p-3">{formatDate(p.createdAt)}</td>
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
    </div>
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
      <div className="flex flex-wrap items-end justify-between gap-3">
        <label className="text-sm">
          <span className="mb-1 block text-gray-600 dark:text-gray-400">Status</span>
          <select
            value={status}
            onChange={(e) => setStatus(e.target.value)}
            className="rounded border border-gray-300 px-3 py-1.5 text-sm dark:border-gray-600 dark:bg-gray-800"
          >
            <option value="">Svi</option>
            <option value="active">Aktivni</option>
            <option value="archived">Arhivirani</option>
          </select>
        </label>
        {can(me, 'product.write') && !creating && (
          <button
            type="button"
            onClick={() => setCreating(true)}
            className="rounded bg-primary-600 px-4 py-1.5 text-sm font-medium text-white hover:bg-primary-700"
          >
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
    <div className="space-y-6">
      <h1 className="admin-heading text-2xl font-bold">Proizvodi</h1>
      {/* useSearchParams needs a Suspense boundary for static rendering at build time. */}
      <Suspense fallback={null}>
        <ProductsView />
      </Suspense>
    </div>
  );
}
