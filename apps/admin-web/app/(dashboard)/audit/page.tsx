'use client';

import { Suspense, useState, type FormEvent } from 'react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import DataState from '@/components/DataState';
import Pagination from '@/components/Pagination';
import { useAudit } from '@/hooks/useAudit';
import { formatDateTime } from '@/lib/format';
import { inputClass } from '@/components/ModalShell';
import { GlassCard } from '@/components/glass/GlassCard';

function stringify(value: unknown): string {
  return value === null || value === undefined ? '—' : JSON.stringify(value);
}

// The operator's reason for a status change (subscription, installation revoke), pulled out of the JSON so it reads as text.
const reasonOf = (after: unknown): string | null =>
  typeof after === 'object' && after !== null && typeof (after as { reason?: unknown }).reason === 'string'
    ? (after as { reason: string }).reason
    : null;

function AuditList({ entityType, entityId }: { entityType: string; entityId: string }) {
  // Page 1 has no cursor; each "next" pushes the cursor the API handed out. The component is
  // remounted (keyed on the filters) when a filter changes, which is what resets this history.
  const [cursors, setCursors] = useState<(string | undefined)[]>([undefined]);
  const cursor = cursors[cursors.length - 1];
  const { data, isLoading, error, refetch, isFetching } = useAudit({ entityType, entityId }, cursor);

  return (
    <GlassCard className="table-card">
      <DataState
        isLoading={isLoading}
        error={error}
        isEmpty={!data || data.items.length === 0}
        emptyMessage="Nema događaja za izabrani filter."
        onRetry={() => void refetch()}
      >
        {data && (
          <div className="data-scroll">
            <table className="data-table">
              <thead>
                <tr>
                  <th scope="col">Vreme</th>
                  <th scope="col">Akter</th>
                  <th scope="col">Akcija</th>
                  <th scope="col">Entitet</th>
                  <th scope="col">Pre</th>
                  <th scope="col">Posle</th>
                  <th scope="col">IP</th>
                </tr>
              </thead>
              <tbody>
                {data.items.map((e) => (
                  <tr key={e.id} className="align-top">
                    <td className="whitespace-nowrap">{formatDateTime(e.createdAt)}</td>
                    <td>
                      {e.actorType}
                      {e.actorId ? ` · ${e.actorId}` : ''}
                    </td>
                    <td className="font-medium">{e.action}</td>
                    <td>
                      <div>{e.entityType}</div>
                      <div className="font-mono text-xs text-soft">{e.entityId ?? '—'}</div>
                    </td>
                    <td className="max-w-xs break-words font-mono text-xs">{stringify(e.before)}</td>
                    <td className="max-w-xs break-words font-mono text-xs">
                      {stringify(e.after)}
                      {reasonOf(e.after) && <div className="mt-1 font-sans text-sm">Razlog: {reasonOf(e.after)}</div>}
                    </td>
                    <td>{e.ip ?? '—'}</td>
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
    </GlassCard>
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

  return (
    <form
      onSubmit={(e: FormEvent) => {
        e.preventDefault();
        onApply(typeInput.trim(), idInput.trim());
      }}
      className="flex flex-wrap items-end gap-3"
    >
      <label className="text-sm">
        <span className="field-label">Tip entiteta</span>
        <input value={typeInput} onChange={(e) => setTypeInput(e.target.value)} className={inputClass} />
      </label>
      <label className="text-sm">
        <span className="field-label">ID entiteta</span>
        <input value={idInput} onChange={(e) => setIdInput(e.target.value)} className={inputClass} />
      </label>
      <button type="submit" className="btn-glass-primary">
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
    <div className="page">
      <h1 className="page-title-sr">Audit</h1>
      {/* useSearchParams needs a Suspense boundary for static rendering at build time. */}
      <Suspense fallback={null}>
        <AuditView />
      </Suspense>
    </div>
  );
}
