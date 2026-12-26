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
import { GlassCard } from '@/components/glass/GlassCard';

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

  const [alarm, setAlarm] = useState<{ tone: 'ok' | 'warn' | 'danger'; text: string } | null>(null);
  const [sendingAlarm, setSendingAlarm] = useState(false);

  const canManage = can(me, 'outbox.manage');

  async function sendTestAlert() {
    setSendingAlarm(true);
    setAlarm(null);
    try {
      const r = await actions.sendTestAlert();
      // sent:false is a 200 (noop provider or failed delivery): show it as a warning, never as success.
      setAlarm({ tone: r.sent ? 'ok' : 'warn', text: r.message });
    } catch (err) {
      const limited = err instanceof ApiError && err.status === 429;
      setAlarm({
        tone: limited ? 'warn' : 'danger',
        text: limited ? 'Probni alarm se može poslati najviše jednom u minutu. Pokušajte ponovo za minut.' : err instanceof ApiError ? err.message : 'Probni alarm nije poslat.',
      });
    } finally {
      setSendingAlarm(false);
    }
  }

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
    <div className="page">
      <div className="page-head">
        <h1 className="page-title-sr">Red događaja</h1>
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
        {canManage && (
          <button type="button" onClick={() => void sendTestAlert()} disabled={sendingAlarm} className="btn-glass btn-sm">
            {sendingAlarm ? 'Šaljem…' : 'Pošalji probni alarm'}
          </button>
        )}
      </div>
      {alarm && (
        <p role={alarm.tone === 'danger' ? 'alert' : 'status'} className={`notice notice-${alarm.tone}`}>
          {alarm.text}
        </p>
      )}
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
          emptyMessage={stuckOnly ? 'Nema zaglavljenih događaja.' : 'Nema neobrađenih događaja.'}
          onRetry={() => void refetch()}
        >
          {data && (
            <div className="data-scroll">
              <table aria-label="Red događaja" className="data-table">
                <thead>
                  <tr>
                    <th scope="col">Vrsta</th>
                    <th scope="col">Pokušaji</th>
                    <th scope="col">Poslednja greška</th>
                    <th scope="col">Poslednji pokušaj</th>
                    <th scope="col">Napravljen</th>
                    <th scope="col">
                      <span className="sr-only">Akcije</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {data.items.map((e) => (
                    <tr key={e.seq} className="align-top">
                      <td className="font-medium">{e.kind}</td>
                      <td>{e.attempts}</td>
                      <td className="max-w-xs break-words">{e.lastError ?? '—'}</td>
                      <td className="whitespace-nowrap">{formatDateTime(e.lastAttemptAt)}</td>
                      <td className="whitespace-nowrap">{formatDateTime(e.createdAt)}</td>
                      <td className="text-right">
                        {canManage && (
                          <button
                            type="button"
                            aria-label={`Odbaci događaj ${e.seq}`}
                            onClick={() => {
                              setNotice(null);
                              setDiscarding(e);
                            }}
                            className="btn-glass btn-glass-outline-danger btn-sm"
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
      </GlassCard>
      <RevokeDialog open={discarding !== null} copy={DISCARD_COPY} onRevoke={discard} onClose={() => setDiscarding(null)} />
    </div>
  );
}
