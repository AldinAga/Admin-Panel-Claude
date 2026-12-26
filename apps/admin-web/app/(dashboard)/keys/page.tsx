'use client';

import { useState } from 'react';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import DataState from '@/components/DataState';
import { FreshTotpDialog } from '@/components/FreshTotpDialog';
import StatusBadge from '@/components/StatusBadge';
import { useKeyActions, useKeys } from '@/hooks/useKeys';
import { useMe } from '@/hooks/useMe';
import { ApiError } from '@/lib/api';
import { formatDateTime } from '@/lib/format';
import { can } from '@/lib/permissions';
import { GlassCard } from '@/components/glass/GlassCard';

type Step = 'idle' | 'confirm' | 'totp';

export default function KeysPage() {
  const { data, isLoading, error, refetch } = useKeys();
  const { data: me } = useMe();
  const actions = useKeyActions();
  const [step, setStep] = useState<Step>('idle');
  const [notice, setNotice] = useState<string | null>(null);
  const [revokeTarget, setRevokeTarget] = useState<{ keyId: string; step: 'confirm' | 'totp' } | null>(null);

  async function rotate(totp: string) {
    try {
      const rotated = await actions.rotate(totp);
      setNotice(`Ključ je rotiran. Novi aktivni ključ: ${rotated.newKeyId}.`);
      setStep('idle');
    } catch (err) {
      // Only a wrong code is worth retrying in the code dialog; anything else is shown as the API worded it.
      if (err instanceof ApiError && err.code !== 'totp_required') {
        setNotice(err.message);
        setStep('idle');
        await actions.refresh();
        return;
      }
      throw err;
    }
  }

  async function revoke(totp: string) {
    if (!revokeTarget) return;
    try {
      const { alreadyRetired } = await actions.revoke(revokeTarget.keyId, totp);
      // A repeat call writes nothing: do not report a revoke that did not happen now.
      setNotice(
        alreadyRetired
          ? `Ključ ${revokeTarget.keyId} je već bio povučen. Ništa nije promenjeno, lista je osvežena.`
          : `Ključ ${revokeTarget.keyId} je opozvan i izašao je iz objavljenog skupa. Worker ponovo izdaje licence koje je potpisao. Proverite ekran Red događaja da nema zaglavljenih događaja.`
      );
      setRevokeTarget(null);
    } catch (err) {
      // Same rule as rotation: only a wrong code stays in the code dialog.
      if (err instanceof ApiError && err.code !== 'totp_required') {
        setNotice(err.message);
        setRevokeTarget(null);
        await actions.refresh();
        return;
      }
      throw err;
    }
  }

  const canRotate = can(me, 'key.rotate');
  return (
    <div className="page">
      <div className="page-head">
        <h1 className="page-title-sr">Ključevi</h1>
        {can(me, 'key.rotate') && !error && (
          <button
            type="button"
            onClick={() => {
              setNotice(null);
              setStep('confirm');
            }}
            className="btn-glass-primary"
          >
            Rotiraj ključ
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
          isEmpty={!data || data.keys.length === 0}
          emptyMessage="Nema ključeva."
          onRetry={() => void refetch()}
        >
          {data && (
            <div className="data-scroll">
              <table aria-label="Ključevi" className="data-table">
                <thead>
                  <tr>
                    <th scope="col">Ključ</th>
                    <th scope="col">Status</th>
                    <th scope="col">Aktivan od</th>
                    <th scope="col">Aktivan do</th>
                    <th scope="col">Povlačenje</th>
                    {canRotate && <th scope="col">Radnje</th>}
                  </tr>
                </thead>
                <tbody>
                  {data.keys.map((k) => (
                    <tr key={k.keyId}>
                      <td className="font-mono text-xs">{k.keyId}</td>
                      <td>
                        <StatusBadge status={k.status} />
                      </td>
                      <td>{formatDateTime(k.activeFrom)}</td>
                      <td>{formatDateTime(k.activeUntil)}</td>
                      <td>{formatDateTime(k.retireAfter)}</td>
                      {canRotate && (
                        <td>
                          {/* Only a rotated-out key that is still trusted ('retiring'): the API refuses the active key and a retired one is already gone. */}
                          {k.status === 'retiring' && (
                            <button
                              type="button"
                              onClick={() => {
                                setNotice(null);
                                setRevokeTarget({ keyId: k.keyId, step: 'confirm' });
                              }}
                              className="btn-glass btn-glass-outline-danger btn-sm"
                              aria-label={`Opozovi ključ ${k.keyId}`}
                            >
                              Opozovi ključ
                            </button>
                          )}
                        </td>
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
              <p className="table-note">Poslednji objavljeni skup ključeva: {formatDateTime(data.latestKeySetIssuedAt)}</p>
            </div>
          )}
        </DataState>
      </GlassCard>
      <ConfirmDialog
        open={step === 'confirm'}
        title="Rotacija ključa"
        confirmLabel="Nastavi"
        message={
          <div className="space-y-2">
            <p>Pravi se novi ključ za potpisivanje licenci. Od trenutka rotacije nove licence se potpisuju novim ključem.</p>
            <p>
              Dosadašnji ključ prestaje da potpisuje, ali ostaje u skupu pouzdanih ključeva do roka povlačenja (najduži zakup plus odloženje
              među proizvodima, najviše 90 dana), pa već izdate licence ostaju važeće. Posle toga se povlači.
            </p>
            <p>Rotacija se ne može poništiti i traži ponovnu potvrdu kodom.</p>
          </div>
        }
        onConfirm={() => setStep('totp')}
        onCancel={() => setStep('idle')}
      />
      <FreshTotpDialog open={step === 'totp'} title="Potvrda rotacije ključa" onCancel={() => setStep('idle')} onConfirm={rotate} />
      <ConfirmDialog
        open={revokeTarget?.step === 'confirm'}
        title="Opoziv ključa"
        confirmLabel="Nastavi"
        message={
          <div className="space-y-2">
            <p>
              Ključ <span className="font-mono text-xs">{revokeTarget?.keyId}</span> odmah izlazi iz objavljenog skupa pouzdanih ključeva. Opoziv se ne može
              poništiti.
            </p>
            <p>
              Opoziv je samo za slučaj da je ključ možda procureo. Posle redovne rotacije se ne radi: stari ključ se sam povlači kad istekne rok
              povlačenja.
            </p>
            <p>
              Licence koje je potpisao ovaj ključ prestaju da važe dok worker ne izda nove, pa instalacije mogu kratko da ostanu bez važeće licence.
            </p>
            <p>
              Pre opoziva proverite na ekranu Red događaja i u radu worker-a da nema zaglavljenih događaja i da se nove licence izdaju. Posle opoziva
              ponovo proverite da nema zaglavljenih događaja (uputstvo: docs/alerts.md i runbooks/signing-key-rotation.md, odeljak Opoziv).
            </p>
            <p>Opoziv traži ponovnu potvrdu kodom.</p>
          </div>
        }
        onConfirm={() => setRevokeTarget((t) => (t ? { ...t, step: 'totp' } : t))}
        onCancel={() => setRevokeTarget(null)}
      />
      <FreshTotpDialog
        open={revokeTarget?.step === 'totp'}
        title="Potvrda opoziva ključa"
        onCancel={() => setRevokeTarget(null)}
        onConfirm={revoke}
      />
    </div>
  );
}
