'use client';

import { useState, type ReactNode } from 'react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import DataState from '@/components/DataState';
import { RevokeDialog } from '@/components/RevokeDialog';
import StatusBadge from '@/components/StatusBadge';
import { useInstallation, useInstallationActions } from '@/hooks/useInstallations';
import { useMe } from '@/hooks/useMe';
import { ApiError } from '@/lib/api';
import { formatDateTime } from '@/lib/format';
import { can } from '@/lib/permissions';
import { statusLabel } from '@/lib/status-labels';
import type { InstallationDetail } from '@/lib/schemas';

const card = 'rounded-lg border border-gray-200 bg-white p-4 dark:border-gray-700 dark:bg-gray-800';
const th = 'p-3';

const KIND_LABEL: Record<string, string> = { on_prem: 'Lokalna instalacija', hosted: 'Hostovana usluga' };

// Licence payload fields are loosely typed by the API (they come from the stored payload), so render defensively.
const asStatus = (v: unknown) => (typeof v === 'string' ? statusLabel(v) : '—');
const asModules = (v: unknown) => (Array.isArray(v) && v.length > 0 ? v.map(String).join(', ') : '—');

function InstallationBody({ detail }: { detail: InstallationDetail }) {
  const { data: me } = useMe();
  const actions = useInstallationActions();
  const [revoking, setRevoking] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  // Newest revision first regardless of how the API orders them.
  const licenses = [...detail.licenses].sort((a, b) => b.revision - a.revision);
  const canRevoke = can(me, 'installation.revoke') && detail.status !== 'revoked';

  async function revoke(reason: string, totp: string) {
    try {
      await actions.revoke(detail.id, reason, totp);
      setNotice('Instalacija je opozvana.');
      setRevoking(false);
    } catch (err) {
      if (err instanceof ApiError && err.code === 'already_revoked') {
        // A new code cannot fix this: show the message and re-read the detail, which now says "revoked".
        setNotice(err.message);
        setRevoking(false);
        await actions.refresh();
        return;
      }
      throw err;
    }
  }

  const fields: Array<[string, ReactNode]> = [
    ['Vrsta', KIND_LABEL[detail.kind] ?? detail.kind],
    ['Verzija', detail.version ?? '—'],
    ['Kanal izdanja', detail.releaseChannel ?? '—'],
    ['Poslednji signal', formatDateTime(detail.lastHeartbeatAt)],
    ['Napravljena', formatDateTime(detail.createdAt)],
    ['Proizvod', detail.productKey],
  ];

  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <h1 className="admin-heading text-2xl font-bold">{detail.name ?? detail.id}</h1>
          <StatusBadge status={detail.status} />
        </div>
        <div className="flex items-center gap-4">
          <Link href={`/clients/${detail.clientId}`} className="text-sm text-primary-600 hover:underline">
            {detail.clientName}
          </Link>
          <Link href={`/subscriptions/${detail.subscriptionId}`} className="text-sm text-primary-600 hover:underline">
            Pretplata
          </Link>
          {canRevoke && (
            <button type="button" onClick={() => setRevoking(true)} className="rounded-md border border-red-300 px-3 py-1.5 text-sm text-red-700">
              Opozovi
            </button>
          )}
        </div>
      </div>
      {notice && (
        <p role="status" className="rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900 dark:bg-amber-900/30 dark:text-amber-200">
          {notice}
        </p>
      )}
      {detail.activationCodeActive && (
        <p role="note" className="rounded-md border border-blue-300 bg-blue-50 p-3 text-sm text-blue-900 dark:bg-blue-900/30 dark:text-blue-200">
          Aktivacioni kod je aktivan
        </p>
      )}
      <section className={card}>
        <dl className="grid gap-4 sm:grid-cols-3">
          {fields.map(([label, value]) => (
            <div key={label}>
              <dt className="text-xs text-gray-500 dark:text-gray-400">{label}</dt>
              <dd className="text-sm font-medium">{value}</dd>
            </div>
          ))}
        </dl>
      </section>
      <section className={card}>
        <h2 className="mb-2 text-lg font-semibold">Licence</h2>
        {licenses.length === 0 ? (
          <p className="text-sm text-gray-500 dark:text-gray-400">Instalacija još nema izdatih licenci.</p>
        ) : (
          <div className="overflow-x-auto">
            <table aria-label="Licence" className="w-full text-left text-sm">
              <thead className="text-gray-500 dark:text-gray-400">
                <tr>
                  <th scope="col" className={th}>Revizija</th>
                  <th scope="col" className={th}>Izdata</th>
                  <th scope="col" className={th}>Važi do</th>
                  <th scope="col" className={th}>Ključ</th>
                  <th scope="col" className={th}>Status pretplate</th>
                  <th scope="col" className={th}>Moduli</th>
                </tr>
              </thead>
              <tbody>
                {licenses.map((l) => (
                  <tr key={l.revision} className="border-t border-gray-100 dark:border-gray-700">
                    <td className="p-3 font-medium">{l.revision}</td>
                    <td className="p-3">{formatDateTime(l.issuedAt)}</td>
                    <td className="p-3">{formatDateTime(l.validUntil)}</td>
                    <td className="p-3">{l.keyId}</td>
                    <td className="p-3">{asStatus(l.subscriptionStatus)}</td>
                    <td className="p-3">{asModules(l.modules)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
      <RevokeDialog open={revoking} onRevoke={revoke} onClose={() => setRevoking(false)} />
    </>
  );
}

export default function InstallationPage() {
  const { id } = useParams<{ id: string }>();
  const { data, isLoading, error, refetch } = useInstallation(id);
  return (
    <div className="space-y-6">
      <DataState isLoading={isLoading} error={error} isEmpty={!data} emptyMessage="Instalacija nije pronađena." onRetry={() => void refetch()}>
        {data && <InstallationBody detail={data} />}
      </DataState>
    </div>
  );
}
