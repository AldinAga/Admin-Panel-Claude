'use client';

import { useState } from 'react';

/**
 * Shows an activation code / service token / otpauth URL exactly once.
 *
 * The value is copied into this component's own state on mount and wiped on
 * close; later prop changes are ignored on purpose. To show a different secret
 * (a second mutation result) remount the component with a new `key`, e.g.
 * `key={result.id}`; a changed `value` alone does nothing. Callers must pass the
 * mutation RESULT straight in (from `mutateAsync` or the mutation's `data`
 * for the dialog's lifetime) and must never write it into a query (`useQuery`,
 * `setQueryData`), because React Query would keep it in its cache after the
 * dialog is gone.
 */
export function OneTimeSecret({
  value,
  label = 'Tajna vrednost',
  format,
  note,
  onClose,
}: {
  value: string;
  label?: string;
  /** Display-only transform (e.g. grouping a code); Kopiraj still copies the value exactly as given. */
  format?: (value: string) => string;
  note?: string;
  onClose: () => void;
}) {
  const [secret, setSecret] = useState<string | null>(value);
  const [copied, setCopied] = useState(false);

  if (secret === null) return null;

  async function copy() {
    try {
      await navigator.clipboard.writeText(secret as string);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  }

  function close() {
    setSecret(null);
    onClose();
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
      <div role="dialog" aria-modal="true" aria-label={label} className="w-full max-w-lg space-y-4 rounded-lg bg-background p-6 shadow-lg">
        <h2 className="text-lg font-semibold">{label}</h2>
        <p role="note" className="text-sm font-medium text-amber-600">
          Prikazuje se samo jednom. Sačuvajte je pre zatvaranja prozora.
        </p>
        <code className="block break-all rounded-md bg-muted px-3 py-2 text-sm">{format ? format(secret) : secret}</code>
        {note && <p className="text-sm text-muted-foreground">{note}</p>}
        <div className="flex justify-end gap-2">
          <button type="button" onClick={copy} className="rounded-md border px-3 py-2 text-sm">
            {copied ? 'Kopirano' : 'Kopiraj'}
          </button>
          <button type="button" onClick={close} className="rounded-md bg-primary px-3 py-2 text-sm text-primary-foreground">
            Zatvori
          </button>
        </div>
      </div>
    </div>
  );
}
