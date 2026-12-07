'use client';

import { useState } from 'react';
import DataState from '@/components/DataState';
import StatusBadge from '@/components/StatusBadge';
import { GlassCard } from '@/components/glass/GlassCard';
import { useFleetItem } from '@/hooks/useFleet';
import { useHeartbeats, useHeartbeatsDaily } from '@/hooks/useHeartbeats';
import { formatDateTime } from '@/lib/format';
import { statusLabel } from '@/lib/status-labels';
import type { HeartbeatDaily } from '@/lib/schemas';

const STRIP_DAYS = 30;

/** "3 d 4 h" / "5 h 12 min" / "7 min"; the heartbeat reports seconds since the installation's process started. */
function formatUptime(sec: number | null): string {
  if (sec === null) return '—';
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  if (d > 0) return `${d} d ${h} h`;
  if (h > 0) return `${h} h ${m} min`;
  return `${m} min`;
}

/** The last `STRIP_DAYS` UTC days ending today, as YYYY-MM-DD (rollup days are UTC). */
function lastDays(now = new Date()): string[] {
  return Array.from({ length: STRIP_DAYS }, (_, i) => {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - (STRIP_DAYS - 1 - i)));
    return d.toISOString().slice(0, 10);
  });
}

const dayLabel = (day: string) => `${day.slice(8, 10)}.${day.slice(5, 7)}.${day.slice(0, 4)}.`;

function UptimeStrip({ daily }: { daily: HeartbeatDaily }) {
  const byDay = new Map(daily.points.map((p) => [p.day, p]));
  return (
    <div className="uptime-strip" role="group" aria-label="Dostupnost u poslednjih 30 dana">
      {lastDays().map((day) => {
        const p = byDay.get(day);
        if (!p) {
          return <div key={day} className="uptime-bar" data-tone="none" role="img" aria-label={`${dayLabel(day)} nema podataka`} />;
        }
        const pct = Math.round(p.uptimeShare * 100);
        const tone = p.uptimeShare >= 0.95 ? 'good' : p.uptimeShare >= 0.5 ? 'warn' : 'bad';
        return (
          <div
            key={day}
            className="uptime-bar"
            data-tone={tone}
            style={{ height: `${Math.max(pct, 8)}%` }}
            role="img"
            aria-label={`${dayLabel(day)} dostupnost ${pct}%`}
          />
        );
      })}
    </div>
  );
}

function Summary({ installationId }: { installationId: string }) {
  const { data, isLoading, error, refetch } = useFleetItem(installationId);
  return (
    <DataState isLoading={isLoading} error={error} isEmpty={!data} emptyMessage="Nema podataka o stanju." onRetry={() => void refetch()}>
      {data && (
        <>
          <dl className="detail-list sm:grid-cols-3">
            <div>
              <dt>Upozorenja</dt>
              <dd className="font-medium">
                {data.warnings.length === 0 ? (
                  'Nema'
                ) : (
                  <span className="flex flex-wrap gap-1">
                    {data.warnings.map((w) => (
                      <StatusBadge key={w} status={w} />
                    ))}
                  </span>
                )}
              </dd>
            </div>
            <div>
              <dt>Verzija protokola</dt>
              <dd className="font-medium">{data.protocolVersion ?? '—'}</dd>
            </div>
            <div>
              <dt>Ciljna verzija</dt>
              <dd className="font-medium">{data.targetVersion ?? '—'}</dd>
            </div>
            <div>
              <dt>Poslednji backup</dt>
              <dd className="font-medium">{formatDateTime(data.lastBackupAt)}</dd>
            </div>
            <div>
              <dt>Poslednje ažuriranje</dt>
              <dd className="font-medium">
                {data.lastUpdateResult ? (
                  <>
                    <StatusBadge status={String(data.lastUpdateResult.status ?? '')} />
                    {data.lastUpdateResult.version ? ` ${String(data.lastUpdateResult.version)}` : ''}
                    {data.lastUpdateResult.reason ? ` · ${String(data.lastUpdateResult.reason)}` : ''}
                  </>
                ) : (
                  '—'
                )}
              </dd>
            </div>
            <div>
              <dt>Utihnula od</dt>
              <dd className="font-medium">{formatDateTime(data.silentSince)}</dd>
            </div>
          </dl>
        </>
      )}
    </DataState>
  );
}

function HeartbeatTable({ installationId }: { installationId: string }) {
  // Newest first; "Starije" pushes the next cursor, "Novije" pops it.
  const [cursors, setCursors] = useState<(string | undefined)[]>([undefined]);
  const { data, isLoading, error, refetch, isFetching } = useHeartbeats(installationId, cursors[cursors.length - 1]);

  return (
    <>
      <DataState
        isLoading={isLoading}
        error={error}
        isEmpty={!data || data.items.length === 0}
        emptyMessage="Instalacija se još nije javila."
        onRetry={() => void refetch()}
      >
        {data && (
          <div className="data-scroll">
            <table aria-label="Poslednji signali" className="data-table">
              <thead>
                <tr>
                  <th scope="col">Primljeno</th>
                  <th scope="col">Verzija</th>
                  <th scope="col">Uptime</th>
                  <th scope="col">Greške</th>
                  <th scope="col">Servisi</th>
                </tr>
              </thead>
              <tbody>
                {data.items.map((h) => (
                  <tr key={h.id}>
                    <td>{formatDateTime(h.receivedAt)}</td>
                    <td>{h.version}</td>
                    <td>{formatUptime(h.uptimeSec)}</td>
                    <td>{h.errorCount ?? '—'}</td>
                    <td>
                      {h.services && Object.keys(h.services).length > 0
                        ? Object.entries(h.services)
                            .map(([name, state]) => `${name}: ${statusLabel(String(state))}`)
                            .join(', ')
                        : '—'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </DataState>
      <div className="pager">
        <button
          type="button"
          className="btn-glass btn-sm"
          disabled={cursors.length === 1 || isFetching}
          onClick={() => setCursors((c) => c.slice(0, -1))}
        >
          Novije
        </button>
        <button
          type="button"
          className="btn-glass btn-sm"
          disabled={!data?.nextCursor || isFetching}
          onClick={() => data?.nextCursor && setCursors((c) => [...c, data.nextCursor as string])}
        >
          Starije
        </button>
      </div>
    </>
  );
}

/** Health of one installation: the fleet summary, a 30-day availability strip and the latest heartbeats. */
export default function HeartbeatPanel({ installationId }: { installationId: string }) {
  const daily = useHeartbeatsDaily(installationId, 30);
  return (
    <GlassCard as="section" aria-label="Zdravlje instalacije" className="card-pad space-y-4">
      <h2 className="card-title">Zdravlje</h2>
      <Summary installationId={installationId} />
      <div>
        <h3 className="field-label">Dostupnost, poslednjih 30 dana</h3>
        <DataState
          isLoading={daily.isLoading}
          error={daily.error}
          isEmpty={!daily.data}
          emptyMessage="Nema podataka."
          onRetry={() => void daily.refetch()}
        >
          {daily.data && <UptimeStrip daily={daily.data} />}
        </DataState>
      </div>
      <div>
        <h3 className="field-label">Poslednji signali</h3>
        <HeartbeatTable installationId={installationId} />
      </div>
    </GlassCard>
  );
}
