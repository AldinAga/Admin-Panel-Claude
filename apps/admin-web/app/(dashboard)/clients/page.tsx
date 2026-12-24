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
import { GlassCard } from '@/components/glass/GlassCard';

function ClientList({ status }: { status: ClientStatusFilter }) {
  // Page 1 has no cursor; the component is remounted (keyed on the filter) when the filter changes, which resets this history.
  const [cursors, setCursors] = useState<(string | undefined)[]>([undefined]);
  const cursor = cursors[cursors.length - 1];
  const { data, isLoading, error, refetch, isFetching } = useClients(status, cursor, { table: true });

  return (
    <GlassCard className="table-card">
      <DataState
        isLoading={isLoading}
        error={error}
        isEmpty={!data || data.items.length === 0}
        emptyMessage="Nema klijenata za izabrani filter."
        onRetry={() => void refetch()}
      >
        {data && (
          <div className="data-scroll">
            <table className="data-table">
              <thead>
                <tr>
                  <th scope="col">Naziv</th>
                  <th scope="col">PIB</th>
                  <th scope="col">E-pošta</th>
                  <th scope="col">Status</th>
                  <th scope="col">Kreiran</th>
                </tr>
              </thead>
              <tbody>
                {data.items.map((c) => (
                  <tr key={c.id}>
                    <td className="font-medium">
                      <Link href={`/clients/${c.id}`} className="link-accent">
                        {c.name}
                      </Link>
                    </td>
                    <td>{c.pib ?? '—'}</td>
                    <td>{c.contactEmail ?? '—'}</td>
                    <td>
                      <StatusBadge status={c.status} />
                    </td>
                    <td>{formatDate(c.createdAt)}</td>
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
    </GlassCard>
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
      <div className="toolbar">
        <label className="text-sm">
          <span className="field-label">Status</span>
          <select value={status} onChange={(e) => setStatus(e.target.value)} className="glass-input glass-input-inline">
            <option value="">Svi</option>
            <option value="active">Aktivni</option>
            <option value="archived">Arhivirani</option>
          </select>
        </label>
        {can(me, 'client.write') && !creating && (
          <button type="button" onClick={() => setCreating(true)} className="btn-glass-primary">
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
    <div className="page">
      <h1 className="page-title-sr">Klijenti</h1>
      {/* useSearchParams needs a Suspense boundary for static rendering at build time. */}
      <Suspense fallback={null}>
        <ClientsView />
      </Suspense>
    </div>
  );
}
