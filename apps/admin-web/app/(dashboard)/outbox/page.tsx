'use client';

import { useState } from 'react';
import DataState from '@/components/DataState';
import Pagination from '@/components/Pagination';
import { RevokeDialog, type ReasonDialogCopy } from '@/components/RevokeDialog';
import { useMe } from '@/hooks/useMe';
import { useOutbox, useOutboxActions } from '@/hooks/useOutbox';
import { ApiError } from '@/lib/api';
import { formatDateTime } from '@/lib/format';
import { can } from '@/lib/permissions';
import type { OutboxEvent } from '@/lib/schemas';

const DISCARD_COPY: ReasonDialogCopy = {
  title: 'Odbacivanje događaja',
  description:
    'Odbačen događaj se nikada ne isporučuje. Ako je to promena pretplate, instalacije ne dobijaju novu licencu dok se pretplata ponovo ne izmeni. Razlog se upisuje u evidenciju.',
  reasonLabel: 'Razlog odbacivanja',
  totpTitle: 'Potvrda odbacivanja događaja',
};

export default function OutboxPage() {
  const [stuckOnly, setStuckOnly] = useState(true);
  // Cursor history belongs to one filter value, so it is dropped whenever the filter flips.
  const [cursors, setCursors] = useState<(string | undefined)[]>([undefined]);
  const { data, isLoading, error, refetch, isFetching } = useOutbox(stuckOnly, cursors[cursors.length - 1]);
  const { data: me } = useMe();
  const actions = useOutboxActions();
  const [discarding, setDiscarding] = useState<OutboxEvent | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const canManage = can(me, 'outbox.manage');

  async function discard(reason: string, totp: string) {
    if (!discarding) return;
    try {
      await actions.discard(discarding.seq, reason, totp);
      setNotice(`Događaj ${discarding.seq} je odbačen.`);
      setDiscarding(null);
    } catch (err) {
      if (err instanceof ApiError && err.code !== 'totp_required') {
        // e.g. outbox_event_not_pending: a new code cannot help, so show the message and re-read the queue.
        setNotice(err.message);
        setDiscarding(null);
        await actions.refresh();
        return;
      }
      throw err;
    }
  }

  const th = 'p-3';
  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="admin-heading text-2xl font-bold">Red događaja</h1>
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={stuckOnly}
            onChange={(e) => {
              setStuckOnly(e.target.checked);
              setCursors([undefined]);
            }}
          />
          Samo zaglavljeni
        </label>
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
          emptyMessage={stuckOnly ? 'Nema zaglavljenih događaja.' : 'Nema neobrađenih događaja.'}
          onRetry={() => void refetch()}
        >
          {data && (
            <div className="overflow-x-auto">
              <table aria-label="Red događaja" className="w-full text-left text-sm">
                <thead className="text-gray-500 dark:text-gray-400">
                  <tr>
                    <th scope="col" className={th}>Vrsta</th>
                    <th scope="col" className={th}>Pokušaji</th>
                    <th scope="col" className={th}>Poslednja greška</th>
                    <th scope="col" className={th}>Poslednji pokušaj</th>
                    <th scope="col" className={th}>Napravljen</th>
                    <th scope="col" className={th}>
                      <span className="sr-only">Akcije</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {data.items.map((e) => (
                    <tr key={e.seq} className="border-t border-gray-100 align-top dark:border-gray-700">
                      <td className="p-3 font-medium">{e.kind}</td>
                      <td className="p-3">{e.attempts}</td>
                      <td className="max-w-xs break-words p-3">{e.lastError ?? '—'}</td>
                      <td className="whitespace-nowrap p-3">{formatDateTime(e.lastAttemptAt)}</td>
                      <td className="whitespace-nowrap p-3">{formatDateTime(e.createdAt)}</td>
                      <td className="p-3 text-right">
                        {canManage && (
                          <button
                            type="button"
                            aria-label={`Odbaci događaj ${e.seq}`}
                            onClick={() => {
                              setNotice(null);
                              setDiscarding(e);
                            }}
                            className="rounded-md border border-red-300 px-3 py-1 text-sm text-red-700"
                          >
                            Odbaci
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
          label="Red događaja"
          nextCursor={data?.nextCursor ?? null}
          canGoBack={cursors.length > 1}
          isFetching={isFetching}
          onNext={(next) => setCursors((c) => [...c, next])}
          onPrevious={() => setCursors((c) => c.slice(0, -1))}
        />
      </div>
      <RevokeDialog open={discarding !== null} copy={DISCARD_COPY} onRevoke={discard} onClose={() => setDiscarding(null)} />
    </div>
  );
}
