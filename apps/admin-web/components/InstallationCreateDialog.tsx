'use client';

import { useRef, useState, type FormEvent } from 'react';
import { FormField } from '@/components/FormField';
import { OneTimeSecret } from '@/components/OneTimeSecret';
import { useInstallationActions, type InstallationKind } from '@/hooks/useInstallations';
import { formatDateTime, groupActivationCode } from '@/lib/format';
import type { CreatedInstallation } from '@/lib/schemas';

const KIND_LABEL: Record<InstallationKind, string> = {
  on_prem: 'Lokalna instalacija (on-prem)',
  hosted: 'Hostovana usluga',
};
const inputClass = 'w-full rounded-md border border-gray-300 px-3 py-2 text-sm dark:border-gray-600 dark:bg-gray-800';

/**
 * Creates an installation and shows its activation code once. Only the kinds the product delivers are offered
 * (admin-api refuses the rest with `delivery_kind_not_allowed`, but there is no reason to let an operator try).
 */
export function InstallationCreateDialog({
  subscriptionId,
  deliveryKinds,
  onClose,
}: {
  subscriptionId: string;
  deliveryKinds: string[];
  onClose: () => void;
}) {
  const actions = useInstallationActions();
  const kinds = (Object.keys(KIND_LABEL) as InstallationKind[]).filter((k) => deliveryKinds.includes(k));
  const [kind, setKind] = useState<InstallationKind | ''>(kinds[0] ?? '');
  const [name, setName] = useState('');
  const [nameError, setNameError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  // The activation code lives only in this state and in OneTimeSecret: it is never written to a query or mutation
  // cache, so closing the dialog really does make it unrecoverable.
  const [created, setCreated] = useState<CreatedInstallation | null>(null);
  // Ref guard: a double click submits twice before the disabled state renders.
  const inFlight = useRef(false);

  if (created) {
    return (
      <OneTimeSecret
        key={created.id}
        value={created.activationCode}
        label="Aktivacioni kod"
        format={groupActivationCode}
        note={`Kod važi 72 sata (do ${formatDateTime(created.activationCodeExpiresAt)}) i može se iskoristiti samo jednom.`}
        onClose={onClose}
      />
    );
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (inFlight.current) return;
    if (!name.trim()) return setNameError('Naziv je obavezan.');
    if (!kind) return;
    inFlight.current = true;
    setPending(true);
    setNameError(null);
    setError(null);
    try {
      setCreated(await actions.create(subscriptionId, { kind, name: name.trim() }));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Instalacija nije napravljena.');
    } finally {
      inFlight.current = false;
      setPending(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm">
      <form
        noValidate
        role="dialog"
        aria-modal="true"
        aria-label="Nova instalacija"
        onSubmit={submit}
        className="w-full max-w-md space-y-4 rounded-xl border border-gray-200 bg-white p-6 text-gray-900 shadow-2xl dark:border-gray-700 dark:bg-gray-900 dark:text-gray-100"
      >
        <h2 className="text-lg font-semibold">Nova instalacija</h2>
        <FormField label="Vrsta">
          {(p) => (
            <select {...p} value={kind} onChange={(e) => setKind(e.target.value as InstallationKind)} className={inputClass}>
              {kinds.map((k) => (
                <option key={k} value={k}>
                  {KIND_LABEL[k]}
                </option>
              ))}
            </select>
          )}
        </FormField>
        <FormField label="Naziv" error={nameError}>
          {(p) => <input {...p} value={name} maxLength={200} onChange={(e) => setName(e.target.value)} className={inputClass} />}
        </FormField>
        {error && (
          <p role="alert" className="text-sm text-red-600">
            {error}
          </p>
        )}
        <div className="flex justify-end gap-2">
          <button type="button" onClick={onClose} disabled={pending} className="rounded-md border px-3 py-2 text-sm">
            Otkaži
          </button>
          <button
            type="submit"
            disabled={pending || !kind}
            className="rounded-md bg-primary-600 px-4 py-2 text-sm font-medium text-white disabled:opacity-50"
          >
            Napravi instalaciju
          </button>
        </div>
      </form>
    </div>
  );
}
