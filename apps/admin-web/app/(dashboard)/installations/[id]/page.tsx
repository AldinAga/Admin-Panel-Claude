'use client';

import { useState, type ReactNode } from 'react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { ChannelDialog } from '@/components/ChannelDialog';
import DataState from '@/components/DataState';
import HeartbeatPanel from '@/components/HeartbeatPanel';
import LicenceStateBadge from '@/components/LicenceStateBadge';
import { RevokeDialog } from '@/components/RevokeDialog';
import StatusBadge from '@/components/StatusBadge';
import { useInstallation, useInstallationActions } from '@/hooks/useInstallations';
import { useMe } from '@/hooks/useMe';
import { useSubscription } from '@/hooks/useSubscriptions';
import { lapsedBecause } from '@/components/SubscriptionForm';
import { ApiError } from '@/lib/api';
import { formatDateTime } from '@/lib/format';
import { can } from '@/lib/permissions';
import { statusLabel } from '@/lib/status-labels';
import type { InstallationDetail } from '@/lib/schemas';
import { GlassCard } from '@/components/glass/GlassCard';

const KIND_LABEL: Record<string, string> = { on_prem: 'Lokalna instalacija', hosted: 'Hostovana usluga' };

// Licence payload fields are loosely typed by the API (they come from the stored payload), so render defensively.
const asStatus = (v: unknown) => (typeof v === 'string' ? statusLabel(v) : '—');
const asModules = (v: unknown) => (Array.isArray(v) && v.length > 0 ? v.map(String).join(', ') : '—');

function InstallationBody({ detail }: { detail: InstallationDetail }) {
  const { data: me } = useMe();
  const actions = useInstallationActions();
  const [revoking, setRevoking] = useState(false);
  const [changingChannel, setChangingChannel] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  // Newest revision first regardless of how the API orders them.
  const licenses = [...detail.licenses].sort((a, b) => b.revision - a.revision);
  const canChannel = can(me, 'release.target') && detail.kind === 'on_prem' && detail.status !== 'revoked';
  const canRevoke = can(me, 'installation.revoke') && detail.status !== 'revoked';
  // The subscription decides whether "Produži" is the way out; without the right to read it (403) the notice is simply absent.
  const subscription = useSubscription(detail.subscriptionId);
  const lapsed = subscription.data && detail.status !== 'revoked' ? lapsedBecause(subscription.data) : null;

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

  const licenceFields: Array<[string, ReactNode]> = [
    ['Poslednja izdata revizija', detail.latestRevision ?? '—'],
    ['Poslednja licenca izdata', formatDateTime(detail.latestIssuedAt)],
    ['Licenca važi do', formatDateTime(detail.latestValidUntil)],
    ['Odlaganje traje do', formatDateTime(detail.latestGraceUntil)],
  ];

  return (
    <>
      <div className="page-head">
        <div className="flex items-center gap-3">
          <h1 className="page-title">{detail.name ?? detail.id}</h1>
          <StatusBadge status={detail.status} />
        </div>
        <div className="flex items-center gap-4">
          <Link href={`/clients/${detail.clientId}`} className="text-sm link-accent">
            {detail.clientName}
          </Link>
          <Link href={`/subscriptions/${detail.subscriptionId}`} className="text-sm link-accent">
            Pretplata
          </Link>
          {canChannel && (
            <button type="button" onClick={() => setChangingChannel(true)} className="btn-glass btn-sm">
              Promeni kanal
            </button>
          )}
          {canRevoke && (
            <button type="button" onClick={() => setRevoking(true)} className="btn-glass btn-glass-outline-danger btn-sm">
              Opozovi
            </button>
          )}
        </div>
      </div>
      {notice && (
        <p role="status" className="notice notice-warn">
          {notice}
        </p>
      )}
      {lapsed && (
        <div role="note" aria-label="Licenca ne važi" className="notice notice-warn space-y-1">
          <p className="notice-title">{lapsed}</p>
          <p>
            Dok se pretplata ne produži, program radi prema režimu isteka proizvoda: zaključavanje odbija poslovne akcije, a siguran
            režim dozvoljava samo bezbedne radnje.
          </p>
          {subscription.data?.status === 'cancelled' ? (
            <Link href={`/clients/${detail.clientId}`} className="link-accent">
              Pretplata je otkazana: napravite novu na stranici klijenta
            </Link>
          ) : (
            <Link href={`/subscriptions/${detail.subscriptionId}`} className="btn-glass-primary btn-sm">
              Produži pretplatu
            </Link>
          )}
        </div>
      )}
      {detail.activationCodeActive && (
        <p role="note" className="notice notice-info">
          Aktivacioni kod je aktivan
        </p>
      )}
      <GlassCard as="section" className="card-pad" aria-label="Stanje licence">
        <div className="flex items-center gap-3">
          <h2 className="card-title">Stanje licence</h2>
          <LicenceStateBadge state={detail.licenceState} />
        </div>
        <p className="text-sm">{detail.licenceCause ?? 'Instalacija još nema izdatu licencu.'}</p>
        <dl className="detail-list sm:grid-cols-3">
          {licenceFields.map(([label, value]) => (
            <div key={label}>
              <dt>{label}</dt>
              <dd className="font-medium">{value}</dd>
            </div>
          ))}
        </dl>
        <p className="text-xs text-soft">
          Stanje se računa na serveru iz poslednje izdate licence i pretplate, istim pravilom kao u programu. Server ne zna koju
          reviziju gateway trenutno drži; ovde se vidi poslednja izdata revizija.
        </p>
      </GlassCard>
      <GlassCard as="section" className="card-pad">
        <dl className="detail-list sm:grid-cols-3">
          {fields.map(([label, value]) => (
            <div key={label}>
              <dt>{label}</dt>
              <dd className="font-medium">{value}</dd>
            </div>
          ))}
        </dl>
      </GlassCard>
      {/* Hosted installations use a service token and never send heartbeats. */}
      {detail.kind === 'on_prem' && <HeartbeatPanel installationId={detail.id} />}
      <GlassCard as="section" className="card-pad">
        <h2 className="card-title">Licence</h2>
        {licenses.length === 0 ? (
          <p className="text-sm text-soft">Instalacija još nema izdatih licenci.</p>
        ) : (
          <div className="data-scroll">
            <table aria-label="Licence" className="data-table">
              <thead>
                <tr>
                  <th scope="col">Revizija</th>
                  <th scope="col">Izdata</th>
                  <th scope="col">Važi do</th>
                  <th scope="col">Ključ</th>
                  <th scope="col">Status pretplate</th>
                  <th scope="col">Moduli</th>
                </tr>
              </thead>
              <tbody>
                {licenses.map((l) => (
                  <tr key={l.revision}>
                    <td className="font-medium">{l.revision}</td>
                    <td>
                      {formatDateTime(l.issuedAt)}
                      {l.resigned ? (
                        <span className="block text-xs text-soft">
                          ponovo potpisano {l.resigned}×, poslednji put {l.lastSignedAt ? formatDateTime(l.lastSignedAt) : '—'}
                        </span>
                      ) : null}
                    </td>
                    <td>{formatDateTime(l.validUntil)}</td>
                    <td>{l.keyId}</td>
                    <td>{asStatus(l.subscriptionStatus)}</td>
                    <td>{asModules(l.modules)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </GlassCard>
      {changingChannel && (
        <ChannelDialog installationId={detail.id} current={detail.releaseChannel} onClose={() => setChangingChannel(false)} />
      )}
      <RevokeDialog open={revoking} onRevoke={revoke} onClose={() => setRevoking(false)} />
    </>
  );
}

export default function InstallationPage() {
  const { id } = useParams<{ id: string }>();
  const { data, isLoading, error, refetch } = useInstallation(id);
  return (
    <div className="page">
      {/* The record's own h1 exists only once loaded; until then, and on error, a hidden one keeps the outline. */}
      {!data && <h1 className="page-title-sr">Instalacija</h1>}
      <DataState
        isLoading={isLoading}
        error={error}
        isEmpty={!data}
        emptyMessage="Instalacija nije pronađena."
        onRetry={() => void refetch()}
      >
        {data && <InstallationBody detail={data} />}
      </DataState>
    </div>
  );
}
