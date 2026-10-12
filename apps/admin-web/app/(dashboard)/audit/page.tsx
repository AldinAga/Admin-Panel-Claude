'use client';

import { Suspense, useState, type FormEvent } from 'react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import DataState from '@/components/DataState';
import Pagination from '@/components/Pagination';
import { useAudit } from '@/hooks/useAudit';
import { formatDateTime } from '@/lib/format';

function stringify(value: unknown): string {
  return value === null || value === undefined ? '—' : JSON.stringify(value);
}

function AuditList({ entityType, entityId }: { entityType: string; entityId: string }) {
  // Page 1 has no cursor; each "next" pushes the cursor the API handed out. The component is
  // remounted (keyed on the filters) when a filter changes, which is what resets this history.
  const [cursors, setCursors] = useState<(string | undefined)[]>([undefined]);
  const cursor = cursors[cursors.length - 1];
  const { data, isLoading, error, refetch, isFetching } = useAudit({ entityType, entityId }, cursor);

  return (
    <div className="rounded-lg border border-gray-200 bg-white dark:border-gray-700 dark:bg-gray-800">
      <DataState
        isLoading={isLoading}
        error={error}
        isEmpty={!data || data.items.length === 0}
        emptyMessage="Nema događaja za izabrani filter."
        onRetry={() => void refetch()}
      >
        {data && (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead className="text-gray-500 dark:text-gray-400">
                <tr>
                  <th scope="col" className="p-3">Vreme</th>
                  <th scope="col" className="p-3">Akter</th>
                  <th scope="col" className="p-3">Akcija</th>
                  <th scope="col" className="p-3">Entitet</th>
                  <th scope="col" className="p-3">Pre</th>
                  <th scope="col" className="p-3">Posle</th>
                  <th scope="col" className="p-3">IP</th>
                </tr>
              </thead>
              <tbody>
                {data.items.map((e) => (
                  <tr key={e.id} className="border-t border-gray-100 align-top dark:border-gray-700">
                    <td className="whitespace-nowrap p-3">{formatDateTime(e.createdAt)}</td>
                    <td className="p-3">
                      {e.actorType}
                      {e.actorId ? ` · ${e.actorId}` : ''}
                    </td>
                    <td className="p-3 font-medium">{e.action}</td>
                    <td className="p-3">
                      <div>{e.entityType}</div>
                      <div className="font-mono text-xs text-gray-500 dark:text-gray-400">{e.entityId ?? '—'}</div>
                    </td>
                    <td className="max-w-xs break-words p-3 font-mono text-xs">{stringify(e.before)}</td>
                    <td className="max-w-xs break-words p-3 font-mono text-xs">{stringify(e.after)}</td>
                    <td className="p-3">{e.ip ?? '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </DataState>
      <Pagination
        label="Audit"
        nextCursor={data?.nextCursor ?? null}
        canGoBack={cursors.length > 1}
        isFetching={isFetching}
        onNext={(next) => setCursors((c) => [...c, next])}
        onPrevious={() => setCursors((c) => c.slice(0, -1))}
      />
    </div>
  );
}

function FilterForm({
  entityType,
  entityId,
  onApply,
}: {
  entityType: string;
  entityId: string;
  onApply: (type: string, id: string) => void;
}) {
  const [typeInput, setTypeInput] = useState(entityType);
  const [idInput, setIdInput] = useState(entityId);
  const inputClass = 'rounded border border-gray-300 px-3 py-1.5 text-sm dark:border-gray-600 dark:bg-gray-800';

  return (
    <form
      onSubmit={(e: FormEvent) => {
        e.preventDefault();
        onApply(typeInput.trim(), idInput.trim());
      }}
      className="flex flex-wrap items-end gap-3"
    >
      <label className="text-sm">
        <span className="mb-1 block text-gray-600 dark:text-gray-400">Tip entiteta</span>
        <input value={typeInput} onChange={(e) => setTypeInput(e.target.value)} className={inputClass} />
      </label>
      <label className="text-sm">
        <span className="mb-1 block text-gray-600 dark:text-gray-400">ID entiteta</span>
        <input value={idInput} onChange={(e) => setIdInput(e.target.value)} className={inputClass} />
      </label>
      <button type="submit" className="rounded bg-primary-600 px-4 py-1.5 text-sm font-medium text-white hover:bg-primary-700">
        Primeni filter
      </button>
    </form>
  );
}

function AuditView() {
  const params = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  // Filters live in the URL so a link to a filtered view works; entityId means nothing without a type.
  const entityType = params.get('entityType') ?? '';
  const entityId = entityType ? (params.get('entityId') ?? '') : '';

  function apply(type: string, id: string) {
    const next = new URLSearchParams();
    if (type) next.set('entityType', type);
    if (type && id) next.set('entityId', id);
    const qs = next.toString();
    router.replace(qs ? `${pathname}?${qs}` : pathname);
  }

  // Changing either filter changes the keys, which remounts both children (the prefixes keep the two siblings
  // from sharing a key, which React warns about): the list drops its cursor
  // history and the inputs follow the URL when it changes from outside (a pasted or followed link).
  const filterKey = `${entityType}|${entityId}`;

  return (
    <div className="space-y-4">
      <FilterForm key={`filter:${filterKey}`} entityType={entityType} entityId={entityId} onApply={apply} />
      <AuditList key={`list:${filterKey}`} entityType={entityType} entityId={entityId} />
    </div>
  );
}

export default function AuditPage() {
  return (
    <div className="space-y-6">
      <h1 className="admin-heading text-2xl font-bold">Audit</h1>
      {/* useSearchParams needs a Suspense boundary for static rendering at build time. */}
      <Suspense fallback={null}>
        <AuditView />
      </Suspense>
    </div>
  );
}
