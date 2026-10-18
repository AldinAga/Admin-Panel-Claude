'use client';

import { useState } from 'react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import ClientForm from '@/components/ClientForm';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import DataState from '@/components/DataState';
import StatusBadge from '@/components/StatusBadge';
import { RELATED_LIMIT, useClient, useClientInstallations, useClientSubscriptions, useUpdateClient } from '@/hooks/useClients';
import { useMe } from '@/hooks/useMe';
import { formatDate, formatDateTime } from '@/lib/format';
import { can } from '@/lib/permissions';
import type { Client } from '@/lib/schemas';
import { GlassCard } from '@/components/glass/GlassCard';

const DETAILS: [string, keyof Client][] = [
  ['Pravno lice', 'legalName'],
  ['PIB', 'pib'],
  ['Matični broj', 'registrationNumber'],
  ['Adresa', 'address'],
  ['E-pošta', 'contactEmail'],
  ['SEF id', 'sefId'],
  ['Beleške', 'notes'],
];

function MoreNote({ nextCursor }: { nextCursor: string | null }) {
  if (nextCursor === null) return null;
  return <p className="table-note">Prikazano je prvih {RELATED_LIMIT} stavki.</p>;
}

function Subscriptions({ clientId, canWrite }: { clientId: string; canWrite: boolean }) {
  const { data, isLoading, error, refetch } = useClientSubscriptions(clientId);
  return (
    <GlassCard as="section" className="card-pad">
      <div className="card-head">
        <h2 className="card-title">Pretplate</h2>
        {canWrite && (
          <Link href={`/clients/${clientId}/subscriptions/new`} className="btn-glass-primary btn-sm">
            Nova pretplata
          </Link>
        )}
      </div>
      <DataState
        isLoading={isLoading}
        error={error}
        isEmpty={!data || data.items.length === 0}
        emptyMessage="Klijent nema pretplata."
        onRetry={() => void refetch()}
      >
        {data && (
          <div className="data-scroll">
            <table className="data-table">
              <thead>
                <tr>
                  <th scope="col">Pretplata</th>
                  <th scope="col">Status</th>
                  <th scope="col">Period do</th>
                  <th scope="col">Instalacije</th>
                </tr>
              </thead>
              <tbody>
                {data.items.map((s) => (
                  <tr key={s.id}>
                    <td className="font-medium">
                      <Link href={`/subscriptions/${s.id}`} className="link-accent">
                        {s.productKey} · {s.planName}
                      </Link>
                    </td>
                    <td>
                      <StatusBadge status={s.status} />
                    </td>
                    <td>{formatDate(s.currentPeriodEnd)}</td>
                    <td>{s.installationCount}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <MoreNote nextCursor={data.nextCursor} />
          </div>
        )}
      </DataState>
    </GlassCard>
  );
}

function Installations({ clientId }: { clientId: string }) {
  const { data, isLoading, error, refetch } = useClientInstallations(clientId);
  return (
    <GlassCard as="section" className="card-pad">
      <h2 className="card-title">Instalacije</h2>
      <DataState
        isLoading={isLoading}
        error={error}
        isEmpty={!data || data.items.length === 0}
        emptyMessage="Klijent nema instalacija."
        onRetry={() => void refetch()}
      >
        {data && (
          <div className="data-scroll">
            <table className="data-table">
              <thead>
                <tr>
                  <th scope="col">Naziv</th>
                  <th scope="col">Proizvod</th>
                  <th scope="col">Status</th>
                  <th scope="col">Verzija</th>
                  <th scope="col">Poslednji signal</th>
                </tr>
              </thead>
              <tbody>
                {data.items.map((i) => (
                  <tr key={i.id}>
                    <td className="font-medium">
                      <Link href={`/installations/${i.id}`} className="link-accent">
                        {i.name ?? i.id}
                      </Link>
                    </td>
                    <td>{i.productKey}</td>
                    <td>
                      <StatusBadge status={i.status} />
                    </td>
                    <td>{i.version ?? '—'}</td>
                    <td>{formatDateTime(i.lastHeartbeatAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <MoreNote nextCursor={data.nextCursor} />
          </div>
        )}
      </DataState>
    </GlassCard>
  );
}

export default function ClientDetailPage() {
  const { id } = useParams<{ id: string }>();
  const { data: me } = useMe();
  const { data: client, isLoading, error, refetch } = useClient(id);
  const update = useUpdateClient(id);
  const [editing, setEditing] = useState(false);
  const [archiving, setArchiving] = useState(false);
  const [archiveError, setArchiveError] = useState<string | null>(null);
  const canWrite = can(me, 'client.write');

  return (
    <div className="page">
      {/* The record's own h1 (its name) exists only once loaded; until then, and on error, a hidden one keeps the outline. */}
      {!client && <h1 className="page-title-sr">Klijent</h1>}
      <DataState isLoading={isLoading} error={error} isEmpty={!client} emptyMessage="Klijent nije pronađen." onRetry={() => void refetch()}>
        {client && (
          <>
            <div className="page-head">
              <div className="flex items-center gap-3">
                <h1 className="page-title">{client.name}</h1>
                <StatusBadge status={client.status} />
              </div>
              {canWrite && !editing && (
                <div className="flex gap-2">
                  <button type="button" onClick={() => setEditing(true)} className="btn-glass btn-sm">
                    Izmeni
                  </button>
                  {client.status !== 'archived' && (
                    <button type="button" onClick={() => setArchiving(true)} className="btn-glass btn-glass-outline-danger btn-sm">
                      Arhiviraj
                    </button>
                  )}
                </div>
              )}
            </div>
            {archiveError && (
              <p role="alert" className="notice notice-danger">
                {archiveError}
              </p>
            )}
            {editing ? (
              <ClientForm
                initial={client}
                submitLabel="Sačuvaj"
                onSubmit={async (values) => {
                  await update.mutateAsync(values);
                  setEditing(false);
                }}
                onCancel={() => setEditing(false)}
              />
            ) : (
              <GlassCard as="dl" className="card-pad detail-list sm:grid-cols-2">
                {DETAILS.map(([label, key]) => (
                  <div key={key}>
                    <dt>{label}</dt>
                    <dd className="whitespace-pre-wrap">{client[key] ?? '—'}</dd>
                  </div>
                ))}
              </GlassCard>
            )}
            <Subscriptions clientId={client.id} canWrite={can(me, 'subscription.write') && client.status !== 'archived'} />
            <Installations clientId={client.id} />
            <ConfirmDialog
              open={archiving}
              title="Arhiviranje klijenta"
              message={`Klijent „${client.name}“ više neće moći da dobija nove pretplate. Postojeći podaci ostaju vidljivi.`}
              confirmLabel="Potvrdi"
              onCancel={() => setArchiving(false)}
              onConfirm={async () => {
                setArchiveError(null);
                try {
                  await update.mutateAsync({ status: 'archived' });
                } catch (err) {
                  // Shown as received; the dialog closes either way so the message is not hidden behind it.
                  setArchiveError(err instanceof Error ? err.message : 'Došlo je do greške.');
                }
                setArchiving(false);
              }}
            />
          </>
        )}
      </DataState>
    </div>
  );
}
