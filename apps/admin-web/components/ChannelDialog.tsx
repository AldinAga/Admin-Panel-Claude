'use client';

import { useRef, useState, type FormEvent } from 'react';
import { FormField } from '@/components/FormField';
import { ModalShell, actionsClass, inputClass, primaryButtonClass, secondaryButtonClass } from '@/components/ModalShell';
import { useSetChannel, type ReleaseChannel } from '@/hooks/useReleases';
import { statusLabel } from '@/lib/status-labels';

/** Moves one installation to the stable or beta release channel (the operator is the only writer, plan D4). */
export function ChannelDialog({
  installationId,
  current,
  onClose,
}: {
  installationId: string;
  current: string | null;
  onClose: () => void;
}) {
  const setChannel = useSetChannel(installationId);
  const [channel, setValue] = useState<ReleaseChannel>(current === 'beta' ? 'beta' : 'stable');
  const [error, setError] = useState<string | null>(null);
  const inFlight = useRef(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (inFlight.current) return;
    inFlight.current = true;
    setError(null);
    try {
      await setChannel.mutateAsync(channel);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Kanal nije promenjen.');
    } finally {
      inFlight.current = false;
    }
  }

  const pending = setChannel.isPending;
  return (
    <ModalShell label="Promeni kanal" size="sm" noValidate onSubmit={submit}>
      <h2>Promeni kanal</h2>
      <FormField label="Kanal izdanja">
        {(p) => (
          <select {...p} value={channel} onChange={(e) => setValue(e.target.value as ReleaseChannel)} className={inputClass}>
            <option value="stable">{statusLabel('stable')}</option>
            <option value="beta">{statusLabel('beta')}</option>
          </select>
        )}
      </FormField>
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
          Sačuvaj
        </button>
      </div>
    </ModalShell>
  );
}
