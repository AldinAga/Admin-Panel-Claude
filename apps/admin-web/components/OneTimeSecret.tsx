'use client';

import { useEffect, useRef, useState } from 'react';
import { copyText, selectElementText } from '@/lib/clipboard';
import { ModalShell, primaryButtonClass, secondaryButtonClass, secretBoxClass } from '@/components/ModalShell';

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
  const [copyFailed, setCopyFailed] = useState(false);
  const box = useRef<HTMLElement | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => () => clearTimeout(timer.current), []);

  if (secret === null) return null;

  async function copy() {
    const ok = await copyText(secret as string);
    setCopied(ok);
    setCopyFailed(!ok);
    clearTimeout(timer.current);
    if (ok) {
      timer.current = setTimeout(() => setCopied(false), 1500);
    } else {
      // Leave the text selected so Ctrl+C finishes the job.
      selectElementText(box.current);
    }
  }

  function close() {
    setSecret(null);
    onClose();
  }

  return (
    <ModalShell label={label}>
      <h2 className="text-lg font-semibold">{label}</h2>
      <p role="note" className="text-sm font-medium text-amber-600 dark:text-amber-400">
        Prikazuje se samo jednom. Sačuvajte je pre zatvaranja prozora.
      </p>
      <code ref={box} className={secretBoxClass}>
        {format ? format(secret) : secret}
      </code>
      {copyFailed && (
        <p role="alert" className="text-sm text-red-600 dark:text-red-400">
          Kopiranje nije uspelo — označite tekst i kopirajte ručno (Ctrl+C)
        </p>
      )}
      {note && <p className="text-sm text-gray-600 dark:text-gray-400">{note}</p>}
      <div className="flex justify-end gap-2 pt-2">
        <button type="button" onClick={copy} className={secondaryButtonClass}>
          {copied ? 'Kopirano' : 'Kopiraj'}
        </button>
        <button type="button" onClick={close} className={primaryButtonClass}>
          Zatvori
        </button>
      </div>
    </ModalShell>
  );
}
