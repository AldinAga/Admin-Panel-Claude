'use client';

import { useState } from 'react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import ClientForm from '@/components/ClientForm';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import DataState from '@/components/DataState';
import StatusBadge from '@/components/StatusBadge';
import {
  RELATED_LIMIT,
  useClient,
  useClientInstallations,
  useClientSubscriptions,
  useUpdateClient,
} from '@/hooks/useClients';
import { useMe } from '@/hooks/useMe';
import { formatDate, formatDateTime } from '@/lib/format';
import { can } from '@/lib/permissions';
import type { Client } from '@/lib/schemas';

const DETAILS: [string, keyof Client][] = [
  ['Pravno lice', 'legalName'],
  ['PIB', 'pib'],
  ['Matični broj', 'registrationNumber'],
  ['Adresa', 'address'],
  ['E-pošta', 'contactEmail'],
  ['SEF id', 'sefId'],
  ['Beleške', 'notes'],
];

const card = 'rounded-lg border border-gray-200 bg-white p-4 dark:border-gray-700 dark:bg-gray-800';
const th = 'p-3';

function MoreNote({ nextCursor }: { nextCursor: string | null }) {
  if (nextCursor === null) return null;
  return <p className="px-3 pb-3 text-xs text-gray-500">Prikazano je prvih {RELATED_LIMIT} stavki.</p>;
}

function Subscriptions({ clientId, canWrite }: { clientId: string; canWrite: boolean }) {
  const { data, isLoading, error, refetch } = useClientSubscriptions(clientId);
  return (
    <section className={card}>
      <div className="mb-2 flex items-center justify-between">
        <h2 className="text-lg font-semibold">Pretplate</h2>
        {canWrite && (
          <Link
            href={`/clients/${clientId}/subscriptions/new`}
            className="rounded bg-primary-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-primary-700"
          >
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
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead className="text-gray-500 dark:text-gray-400">
                <tr>
                  <th scope="col" className={th}>Pretplata</th>
                  <th scope="col" className={th}>Status</th>
                  <th scope="col" className={th}>Period do</th>
                  <th scope="col" className={th}>Instalacije</th>
                </tr>
              </thead>
              <tbody>
                {data.items.map((s) => (
                  <tr key={s.id} className="border-t border-gray-100 dark:border-gray-700">
                    <td className="p-3 font-medium">
                      <Link href={`/subscriptions/${s.id}`} className="text-primary-600 hover:underline">
                        {s.productKey} · {s.planName}
                      </Link>
                    </td>
                    <td className="p-3">
                      <StatusBadge status={s.status} />
                    </td>
                    <td className="p-3">{formatDate(s.currentPeriodEnd)}</td>
                    <td className="p-3">{s.installationCount}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <MoreNote nextCursor={data.nextCursor} />
          </div>
        )}
      </DataState>
    </section>
  );
}

function Installations({ clientId }: { clientId: string }) {
  const { data, isLoading, error, refetch } = useClientInstallations(clientId);
  return (
    <section className={card}>
      <h2 className="mb-2 text-lg font-semibold">Instalacije</h2>
      <DataState
        isLoading={isLoading}
        error={error}
        isEmpty={!data || data.items.length === 0}
        emptyMessage="Klijent nema instalacija."
        onRetry={() => void refetch()}
      >
        {data && (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead className="text-gray-500 dark:text-gray-400">
                <tr>
                  <th scope="col" className={th}>Naziv</th>
                  <th scope="col" className={th}>Proizvod</th>
                  <th scope="col" className={th}>Status</th>
                  <th scope="col" className={th}>Verzija</th>
                  <th scope="col" className={th}>Poslednji signal</th>
                </tr>
              </thead>
              <tbody>
                {data.items.map((i) => (
                  <tr key={i.id} className="border-t border-gray-100 dark:border-gray-700">
                    <td className="p-3 font-medium">
                      <Link href={`/installations/${i.id}`} className="text-primary-600 hover:underline">
                        {i.name ?? i.id}
                      </Link>
                    </td>
                    <td className="p-3">{i.productKey}</td>
                    <td className="p-3">
                      <StatusBadge status={i.status} />
                    </td>
                    <td className="p-3">{i.version ?? '—'}</td>
                    <td className="p-3">{formatDateTime(i.lastHeartbeatAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <MoreNote nextCursor={data.nextCursor} />
          </div>
        )}
      </DataState>
    </section>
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
    <div className="space-y-6">
      <DataState isLoading={isLoading} error={error} isEmpty={!client} emptyMessage="Klijent nije pronađen." onRetry={() => void refetch()}>
        {client && (
          <>
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-3">
                <h1 className="admin-heading text-2xl font-bold">{client.name}</h1>
                <StatusBadge status={client.status} />
              </div>
              {canWrite && !editing && (
                <div className="flex gap-2">
                  <button type="button" onClick={() => setEditing(true)} className="rounded-md border px-3 py-1.5 text-sm">
                    Izmeni
                  </button>
                  {client.status !== 'archived' && (
                    <button type="button" onClick={() => setArchiving(true)} className="rounded-md border border-red-300 px-3 py-1.5 text-sm text-red-700">
                      Arhiviraj
                    </button>
                  )}
                </div>
              )}
            </div>
            {archiveError && (
              <p role="alert" className="rounded-md border border-red-300 bg-red-50 p-3 text-sm text-red-800 dark:bg-red-900/30 dark:text-red-200">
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
              <dl className={`${card} grid gap-3 text-sm sm:grid-cols-2`}>
                {DETAILS.map(([label, key]) => (
                  <div key={key}>
                    <dt className="text-gray-500 dark:text-gray-400">{label}</dt>
                    <dd className="whitespace-pre-wrap break-words">{client[key] ?? '—'}</dd>
                  </div>
                ))}
              </dl>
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
