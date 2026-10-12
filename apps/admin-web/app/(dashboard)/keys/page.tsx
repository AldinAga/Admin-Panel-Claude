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

type Step = 'idle' | 'confirm' | 'totp';

export default function KeysPage() {
  const { data, isLoading, error, refetch } = useKeys();
  const { data: me } = useMe();
  const actions = useKeyActions();
  const [step, setStep] = useState<Step>('idle');
  const [notice, setNotice] = useState<string | null>(null);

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

  const th = 'p-3';
  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="admin-heading text-2xl font-bold">Ključevi</h1>
        {can(me, 'key.rotate') && !error && (
          <button
            type="button"
            onClick={() => {
              setNotice(null);
              setStep('confirm');
            }}
            className="rounded-lg bg-primary-600 px-4 py-2 text-sm font-medium text-white hover:bg-primary-700"
          >
            Rotiraj ključ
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
          isEmpty={!data || data.keys.length === 0}
          emptyMessage="Nema ključeva."
          onRetry={() => void refetch()}
        >
          {data && (
            <div className="overflow-x-auto">
              <table aria-label="Ključevi" className="w-full text-left text-sm">
                <thead className="text-gray-500 dark:text-gray-400">
                  <tr>
                    <th scope="col" className={th}>Ključ</th>
                    <th scope="col" className={th}>Status</th>
                    <th scope="col" className={th}>Aktivan od</th>
                    <th scope="col" className={th}>Aktivan do</th>
                    <th scope="col" className={th}>Povlačenje</th>
                  </tr>
                </thead>
                <tbody>
                  {data.keys.map((k) => (
                    <tr key={k.keyId} className="border-t border-gray-100 dark:border-gray-700">
                      <td className="p-3 font-mono text-xs">{k.keyId}</td>
                      <td className="p-3">
                        <StatusBadge status={k.status} />
                      </td>
                      <td className="p-3">{formatDateTime(k.activeFrom)}</td>
                      <td className="p-3">{formatDateTime(k.activeUntil)}</td>
                      <td className="p-3">{formatDateTime(k.retireAfter)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <p className="border-t border-gray-100 p-3 text-xs text-gray-500 dark:border-gray-700 dark:text-gray-400">
                Poslednji objavljeni skup ključeva: {formatDateTime(data.latestKeySetIssuedAt)}
              </p>
            </div>
          )}
        </DataState>
      </div>
      <ConfirmDialog
        open={step === 'confirm'}
        title="Rotacija ključa"
        confirmLabel="Nastavi"
        message={
          <div className="space-y-2">
            <p>Pravi se novi ključ za potpisivanje licenci. Od trenutka rotacije nove licence se potpisuju novim ključem.</p>
            <p>
              Dosadašnji ključ prestaje da potpisuje, ali ostaje u skupu pouzdanih ključeva do roka povlačenja (najduži
              zakup plus odloženje među proizvodima, najviše 90 dana), pa već izdate licence ostaju važeće. Posle toga
              se povlači.
            </p>
            <p>Rotacija se ne može poništiti i traži ponovnu potvrdu kodom.</p>
          </div>
        }
        onConfirm={() => setStep('totp')}
        onCancel={() => setStep('idle')}
      />
      <FreshTotpDialog open={step === 'totp'} title="Potvrda rotacije ključa" onCancel={() => setStep('idle')} onConfirm={rotate} />
    </div>
  );
}
