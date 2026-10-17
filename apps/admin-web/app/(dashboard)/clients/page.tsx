'use client';

import { Suspense, useEffect, useState } from 'react';
import Link from 'next/link';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import ClientForm from '@/components/ClientForm';
import DataState from '@/components/DataState';
import Pagination from '@/components/Pagination';
import StatusBadge from '@/components/StatusBadge';
import { useClients, useCreateClient, type ClientStatusFilter } from '@/hooks/useClients';
import { useMe } from '@/hooks/useMe';
import { formatDate } from '@/lib/format';
import { can } from '@/lib/permissions';

function ClientList({ status }: { status: ClientStatusFilter }) {
  // Page 1 has no cursor; the component is remounted (keyed on the filter) when the filter changes, which resets this history.
  const [cursors, setCursors] = useState<(string | undefined)[]>([undefined]);
  const cursor = cursors[cursors.length - 1];
  const { data, isLoading, error, refetch, isFetching } = useClients(status, cursor);

  return (
    <div className="rounded-lg border border-gray-200 bg-white dark:border-gray-700 dark:bg-gray-800">
      <DataState
        isLoading={isLoading}
        error={error}
        isEmpty={!data || data.items.length === 0}
        emptyMessage="Nema klijenata za izabrani filter."
        onRetry={() => void refetch()}
      >
        {data && (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead className="text-gray-500 dark:text-gray-400">
                <tr>
                  <th scope="col" className="p-3">
                    Naziv
                  </th>
                  <th scope="col" className="p-3">
                    PIB
                  </th>
                  <th scope="col" className="p-3">
                    E-pošta
                  </th>
                  <th scope="col" className="p-3">
                    Status
                  </th>
                  <th scope="col" className="p-3">
                    Kreiran
                  </th>
                </tr>
              </thead>
              <tbody>
                {data.items.map((c) => (
                  <tr key={c.id} className="border-t border-gray-100 dark:border-gray-700">
                    <td className="p-3 font-medium">
                      <Link href={`/clients/${c.id}`} className="text-primary-600 hover:underline">
                        {c.name}
                      </Link>
                    </td>
                    <td className="p-3">{c.pib ?? '—'}</td>
                    <td className="p-3">{c.contactEmail ?? '—'}</td>
                    <td className="p-3">
                      <StatusBadge status={c.status} />
                    </td>
                    <td className="p-3">{formatDate(c.createdAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </DataState>
      <Pagination
        label="Klijenti"
        nextCursor={data?.nextCursor ?? null}
        canGoBack={cursors.length > 1}
        isFetching={isFetching}
        onNext={(next) => setCursors((c) => [...c, next])}
        onPrevious={() => setCursors((c) => c.slice(0, -1))}
      />
    </div>
  );
}

function ClientsView() {
  const params = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const { data: me } = useMe();
  const create = useCreateClient();
  const [creating, setCreating] = useState(false);
  const wantsNew = params.get('new') === '1';

  const mayCreate = can(me, 'client.write');

  // The dock's "+ Klijent" arrives as ?new=1. Open the same form the page's own button opens, but only for an
  // operator who may (a hand-typed URL must not bypass the dock's hiding), then drop the marker either way so a
  // refresh or the back button does not reopen it. The status filter is kept. `me` loads asynchronously, so the
  // marker stays in place until the permission can be judged.
  useEffect(() => {
    if (!wantsNew || !me) return;
    if (mayCreate) setCreating(true);
    const rest = new URLSearchParams(params.toString());
    rest.delete('new');
    const query = rest.toString();
    router.replace(query ? `${pathname}?${query}` : pathname);
  }, [wantsNew, me, mayCreate, params, router, pathname]);

  // The filter lives in the URL so a link to a filtered view works. Anything but the two known values means "all".
  const raw = params.get('status');
  const status: ClientStatusFilter = raw === 'active' || raw === 'archived' ? raw : '';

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
        {can(me, 'client.write') && !creating && (
          <button
            type="button"
            onClick={() => setCreating(true)}
            className="rounded bg-primary-600 px-4 py-1.5 text-sm font-medium text-white hover:bg-primary-700"
          >
            Novi klijent
          </button>
        )}
      </div>
      {creating && (
        <ClientForm
          submitLabel="Sačuvaj"
          onSubmit={async (values) => {
            await create.mutateAsync(values);
            setCreating(false);
          }}
          onCancel={() => setCreating(false)}
        />
      )}
      <ClientList key={status} status={status} />
    </div>
  );
}

export default function ClientsPage() {
  return (
    <div className="space-y-6">
      <h1 className="admin-heading text-2xl font-bold">Klijenti</h1>
      {/* useSearchParams needs a Suspense boundary for static rendering at build time. */}
      <Suspense fallback={null}>
        <ClientsView />
      </Suspense>
    </div>
  );
}
