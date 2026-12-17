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
import { GlassCard } from '@/components/glass/GlassCard';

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
    <div className="page">
      <div className="page-head">
        <h1 className="page-title-sr">Operateri</h1>
        {canManage && !error && (
          <button
            type="button"
            onClick={() => {
              setNotice(null);
              setForm({ operator: null });
            }}
            className="btn-glass-primary"
          >
            Novi operater
          </button>
        )}
      </div>
      {notice && (
        <p role="status" className="notice notice-warn">
          {notice}
        </p>
      )}
      <GlassCard className="table-card">
        <DataState
          isLoading={isLoading}
          error={error}
          isEmpty={!data || data.items.length === 0}
          emptyMessage="Nema operatera."
          onRetry={() => void refetch()}
        >
          {data && (
            <div className="data-scroll">
              <table aria-label="Operateri" className="data-table">
                <thead>
                  <tr>
                    <th scope="col">E-pošta</th>
                    <th scope="col">Ime</th>
                    <th scope="col">Uloge</th>
                    <th scope="col">Status</th>
                    <th scope="col">Poslednja prijava</th>
                    <th scope="col">
                      <span className="sr-only">Akcije</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {data.items.map((o) => (
                    <tr key={o.id}>
                      <td>{o.email}</td>
                      <td>{o.displayName}</td>
                      <td>
                        {o.roles.map((r) => (
                          <span key={r} className="chip">
                            {roleLabel(r)}
                          </span>
                        ))}
                      </td>
                      <td>
                        <span className="status-badge" data-tone={o.status === 'active' ? 'good' : 'neutral'}>
                          {STATUS_LABEL[o.status] ?? o.status}
                        </span>
                      </td>
                      <td>{formatDateTime(o.lastLoginAt)}</td>
                      <td className="text-right">
                        {canManage && (
                          <button
                            type="button"
                            aria-label={`Izmeni ${o.email}`}
                            onClick={() => {
                              setNotice(null);
                              setForm({ operator: o });
                            }}
                            className="btn-glass btn-sm"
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
      </GlassCard>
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
