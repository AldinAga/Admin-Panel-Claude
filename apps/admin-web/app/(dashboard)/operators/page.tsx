'use client';

import { useState } from 'react';
import DataState from '@/components/DataState';
import { OperatorForm, type OperatorChanges } from '@/components/OperatorForm';
import { OtpauthQr } from '@/components/OtpauthQr';
import Pagination from '@/components/Pagination';
import { useMe } from '@/hooks/useMe';
import { useOperatorActions, useOperators, type NewOperatorInput } from '@/hooks/useOperators';
import { formatDateTime } from '@/lib/format';
import { can } from '@/lib/permissions';
import { roleLabel } from '@/lib/role-labels';
import type { CreatedOperator, Operator } from '@/lib/schemas';

const STATUS_LABEL: Record<string, string> = { active: 'Aktivan', disabled: 'Onemogućen' };

export default function OperatorsPage() {
  // Page 1 has no cursor; each "next" pushes the cursor the API handed out.
  const [cursors, setCursors] = useState<(string | undefined)[]>([undefined]);
  const { data, isLoading, error, refetch, isFetching } = useOperators(cursors[cursors.length - 1]);
  const { data: me } = useMe();
  const actions = useOperatorActions();
  const [form, setForm] = useState<{ operator: Operator | null } | null>(null);
  // The new operator's otpauth address lives only here and in OtpauthQr: never in a query or mutation cache.
  const [created, setCreated] = useState<CreatedOperator | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const canManage = can(me, 'operator.manage');
  const th = 'p-3';

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="admin-heading text-2xl font-bold">Operateri</h1>
        {canManage && !error && (
          <button
            type="button"
            onClick={() => {
              setNotice(null);
              setForm({ operator: null });
            }}
            className="rounded-lg bg-primary-600 px-4 py-2 text-sm font-medium text-white hover:bg-primary-700"
          >
            Novi operater
          </button>
        )}
      </div>
      {notice && (
        <p role="status" className="rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900 dark:bg-amber-900/30 dark:text-amber-200">
          {notice}
        </p>
      )}
      <div className="rounded-lg border border-gray-200 bg-white dark:border-gray-700 dark:bg-gray-800">
        <DataState
          isLoading={isLoading}
          error={error}
          isEmpty={!data || data.items.length === 0}
          emptyMessage="Nema operatera."
          onRetry={() => void refetch()}
        >
          {data && (
            <div className="overflow-x-auto">
              <table aria-label="Operateri" className="w-full text-left text-sm">
                <thead className="text-gray-500 dark:text-gray-400">
                  <tr>
                    <th scope="col" className={th}>E-pošta</th>
                    <th scope="col" className={th}>Ime</th>
                    <th scope="col" className={th}>Uloge</th>
                    <th scope="col" className={th}>Status</th>
                    <th scope="col" className={th}>Poslednja prijava</th>
                    <th scope="col" className={th}>
                      <span className="sr-only">Akcije</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {data.items.map((o) => (
                    <tr key={o.id} className="border-t border-gray-100 dark:border-gray-700">
                      <td className="p-3">{o.email}</td>
                      <td className="p-3">{o.displayName}</td>
                      <td className="p-3">
                        {o.roles.map((r) => (
                          <span key={r} className="mr-1 inline-block rounded-full bg-gray-100 px-2 py-0.5 text-xs dark:bg-gray-700">
                            {roleLabel(r)}
                          </span>
                        ))}
                      </td>
                      <td className="p-3">{STATUS_LABEL[o.status] ?? o.status}</td>
                      <td className="p-3">{formatDateTime(o.lastLoginAt)}</td>
                      <td className="p-3 text-right">
                        {canManage && (
                          <button
                            type="button"
                            aria-label={`Izmeni ${o.email}`}
                            onClick={() => {
                              setNotice(null);
                              setForm({ operator: o });
                            }}
                            className="rounded-md border px-3 py-1 text-sm"
                          >
                            Izmeni
                          </button>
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
          label="Operateri"
          nextCursor={data?.nextCursor ?? null}
          canGoBack={cursors.length > 1}
          isFetching={isFetching}
          onNext={(next) => setCursors((c) => [...c, next])}
          onPrevious={() => setCursors((c) => c.slice(0, -1))}
        />
      </div>
      {form && form.operator === null && (
        <OperatorForm
          operator={null}
          onSubmit={async (input: NewOperatorInput, totp) => {
            setCreated(await actions.create(input, totp));
          }}
          onClose={() => setForm(null)}
        />
      )}
      {form && form.operator && (
        <OperatorForm
          key={form.operator.id}
          operator={form.operator}
          onSubmit={async (changes: OperatorChanges, totp) => {
            await actions.update(form.operator!.id, changes, totp);
            setNotice('Operater je izmenjen.');
          }}
          onClose={() => setForm(null)}
        />
      )}
      {created && <OtpauthQr key={created.id} uri={created.otpauthUri} onClose={() => setCreated(null)} />}
    </div>
  );
}
