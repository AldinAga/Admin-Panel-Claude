'use client';

import { useEffect, useId, useRef, useState, type FormEvent } from 'react';

/**
 * Re-confirmation with a fresh TOTP code, shared by every action admin-api
 * protects with one. `onConfirm` is expected to throw (typically an ApiError
 * with `totp_required`) when the code is wrong: the dialog then shows the
 * message, clears the field and stays open for another code. The caller closes
 * it (sets `open` to false) after a successful confirm.
 */
export function FreshTotpDialog({
  open,
  title,
  onConfirm,
  onCancel,
}: {
  open: boolean;
  title: string;
  onConfirm: (totp: string) => Promise<void>;
  onCancel?: () => void;
}) {
  const inputId = useId();
  const [code, setCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  // Ref guard: a double click submits twice before the disabled state renders.
  const inFlight = useRef(false);

  // The component stays mounted while closed, so reset explicitly: a reopened
  // dialog must not show the previous attempt's error or half-typed code.
  useEffect(() => {
    if (!open) {
      setCode('');
      setError(null);
    }
  }, [open]);

  if (!open) return null;

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (inFlight.current || !/^\d{6}$/.test(code)) return;
    inFlight.current = true;
    setPending(true);
    setError(null);
    try {
      await onConfirm(code);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Potvrda nije uspela.');
    } finally {
      // A TOTP code is single-use, so it is never kept for a retry.
      setCode('');
      inFlight.current = false;
      setPending(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm">
      <form
        role="dialog"
        aria-modal="true"
        aria-label={title}
        onSubmit={submit}
        className="w-full max-w-md space-y-4 rounded-xl border border-gray-200 bg-white p-6 text-gray-900 shadow-2xl dark:border-gray-700 dark:bg-gray-900 dark:text-gray-100"
      >
        <h2 className="text-lg font-semibold">{title}</h2>
        <div className="space-y-1">
          <label htmlFor={inputId} className="block text-sm font-medium">
            Kod iz aplikacije za autentifikaciju
          </label>
          <input
            id={inputId}
            inputMode="numeric"
            autoComplete="one-time-code"
            autoFocus
            maxLength={6}
            value={code}
            disabled={pending}
            onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
            className="w-full rounded-md border px-3 py-2 tracking-widest"
          />
        </div>
        {error && (
          <p role="alert" className="text-sm text-red-600">
            {error}
          </p>
        )}
        <div className="flex justify-end gap-2">
          {onCancel && (
            <button type="button" onClick={onCancel} disabled={pending} className="rounded-md border px-3 py-2 text-sm">
              Otkaži
            </button>
          )}
          <button
            type="submit"
            disabled={pending || code.length !== 6}
            className="rounded-md bg-primary-600 px-3 py-2 text-sm font-medium text-white hover:bg-primary-700 disabled:opacity-50"
          >
            Potvrdi
          </button>
        </div>
      </form>
    </div>
  );
}
