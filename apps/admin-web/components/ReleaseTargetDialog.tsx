'use client';

import { useRef, useState, type FormEvent } from 'react';
import { FormField } from '@/components/FormField';
import { ModalShell, actionsClass, inputClass, primaryButtonClass, secondaryButtonClass } from '@/components/ModalShell';
import { useProductInstallations, useReleases, useSetTarget, type ReleaseChannel, type SetTargetInput } from '@/hooks/useReleases';
import { statusLabel } from '@/lib/status-labels';

export const DEFAULT_WINDOW_TZ = 'Europe/Belgrade';

// Serbian plural: 1, 21, 31... (not 11) take the first form; 2-4, 22-24... (not 12-14) the second; the rest the third.
function pluralSr(n: number, one: string, few: string, many: string): string {
  const last = n % 10;
  const lastTwo = n % 100;
  if (last === 1 && lastTwo !== 11) return one;
  if (last >= 2 && last <= 4 && !(lastTwo >= 12 && lastTwo <= 14)) return few;
  return many;
}

export function protocolUnknownNote(n: number): string {
  const head = `${n} ${pluralSr(n, 'instalacija još nije javila', 'instalacije još nisu javile', 'instalacija još nije javilo')}`;
  return `${head} verziju protokola i ipak će dobiti ciljnu verziju.`;
}

/**
 * Sets (or replaces) a target version for one installation or a whole release channel of a product.
 * admin-api owns the rules; its 409 `protocol_incompatible` and 422 `window_invalid` messages are shown as received.
 */
export function ReleaseTargetDialog({ productId, onClose }: { productId: string; onClose: () => void }) {
  const releases = useReleases(productId);
  const installations = useProductInstallations(productId);
  const setTarget = useSetTarget();

  const [scope, setScope] = useState<'installation' | 'channel'>('channel');
  const [search, setSearch] = useState('');
  const [installationId, setInstallationId] = useState('');
  const [channel, setChannel] = useState<ReleaseChannel>('stable');
  const [releaseId, setReleaseId] = useState('');
  const [windowStart, setWindowStart] = useState('');
  const [windowEnd, setWindowEnd] = useState('');
  const [windowTz, setWindowTz] = useState(DEFAULT_WINDOW_TZ);
  const [error, setError] = useState<string | null>(null);
  const [unknown, setUnknown] = useState<number | null>(null);
  // Ref guard: a double click submits twice before the disabled state renders.
  const inFlight = useRef(false);

  const needle = search.trim().toLowerCase();
  const candidates = (installations.data?.items ?? []).filter(
    (i) => i.kind === 'on_prem' && i.status !== 'revoked' && (needle === '' || (i.name ?? '').toLowerCase().includes(needle) || i.clientName.toLowerCase().includes(needle))
  );

  if (unknown !== null) {
    return (
      <ModalShell label="Ciljna verzija postavljena">
        <h2>Ciljna verzija je postavljena</h2>
        <p role="status" className="notice notice-warn">
          {protocolUnknownNote(unknown)}
        </p>
        <div className={actionsClass}>
          <button type="button" onClick={onClose} className={primaryButtonClass}>
            Zatvori
          </button>
        </div>
      </ModalShell>
    );
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (inFlight.current) return;
    if (!releaseId) return setError('Izaberite izdanje.');
    if (scope === 'installation' && !installationId) return setError('Izaberite instalaciju.');
    if (!windowStart !== !windowEnd) return setError('Unesite oba kraja prozora ili nijedan.');

    const body: SetTargetInput = { releaseId };
    if (scope === 'installation') body.installationId = installationId;
    else body.channel = channel;
    if (windowStart && windowEnd) {
      body.windowStart = windowStart;
      body.windowEnd = windowEnd;
      body.windowTz = windowTz.trim() || DEFAULT_WINDOW_TZ;
    }

    inFlight.current = true;
    setError(null);
    try {
      const result = await setTarget.mutateAsync(body);
      if (result.protocolUnknown > 0) setUnknown(result.protocolUnknown);
      else onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Ciljna verzija nije postavljena.');
    } finally {
      inFlight.current = false;
    }
  }

  const pending = setTarget.isPending;
  return (
    <ModalShell label="Postavi ciljnu verziju" noValidate onSubmit={submit}>
      <h2>Postavi ciljnu verziju</h2>
      <FormField label="Za">
        {(p) => (
          <select {...p} value={scope} onChange={(e) => setScope(e.target.value as 'installation' | 'channel')} className={inputClass}>
            <option value="channel">Kanal izdanja</option>
            <option value="installation">Jednu instalaciju</option>
          </select>
        )}
      </FormField>
      {scope === 'channel' ? (
        <FormField label="Kanal">
          {(p) => (
            <select {...p} value={channel} onChange={(e) => setChannel(e.target.value as ReleaseChannel)} className={inputClass}>
              <option value="stable">{statusLabel('stable')}</option>
              <option value="beta">{statusLabel('beta')}</option>
            </select>
          )}
        </FormField>
      ) : (
        <>
          <FormField label="Pretraga instalacija">
            {(p) => <input {...p} type="search" value={search} onChange={(e) => setSearch(e.target.value)} className={inputClass} />}
          </FormField>
          <FormField
            label="Instalacija"
            hint={installations.data?.nextCursor ? 'Prikazano je prvih 100 instalacija proizvoda; suzite pretragu.' : undefined}
          >
            {(p) => (
              <select {...p} value={installationId} onChange={(e) => setInstallationId(e.target.value)} className={inputClass}>
                <option value="">Izaberite…</option>
                {candidates.map((i) => (
                  <option key={i.id} value={i.id}>
                    {i.name ?? i.id} ({i.clientName})
                  </option>
                ))}
              </select>
            )}
          </FormField>
        </>
      )}
      <FormField label="Izdanje">
        {(p) => (
          <select {...p} value={releaseId} onChange={(e) => setReleaseId(e.target.value)} className={inputClass}>
            <option value="">Izaberite…</option>
            {releases.data?.items.map((r) => (
              <option key={r.id} value={r.id}>
                {r.version} ({statusLabel(r.channel)})
              </option>
            ))}
          </select>
        )}
      </FormField>
      <fieldset className="space-y-2">
        <legend className="text-sm font-medium">Prozor ažuriranja (opciono)</legend>
        <div className="flex gap-2">
          <FormField label="Od">{(p) => <input {...p} type="time" value={windowStart} onChange={(e) => setWindowStart(e.target.value)} className={inputClass} />}</FormField>
          <FormField label="Do">{(p) => <input {...p} type="time" value={windowEnd} onChange={(e) => setWindowEnd(e.target.value)} className={inputClass} />}</FormField>
        </div>
        <FormField label="Vremenska zona" hint="Prozor može da pređe ponoć. Prazno znači bilo kada.">
          {(p) => <input {...p} value={windowTz} maxLength={64} onChange={(e) => setWindowTz(e.target.value)} className={inputClass} />}
        </FormField>
      </fieldset>
      {error && (
        <p role="alert" className="text-sm text-error">
          {error}
        </p>
      )}
      <div className={actionsClass}>
        <button type="button" onClick={onClose} disabled={pending} className={secondaryButtonClass}>
          Otkaži
        </button>
        <button type="submit" disabled={pending} className={primaryButtonClass}>
          Postavi
        </button>
      </div>
    </ModalShell>
  );
}
