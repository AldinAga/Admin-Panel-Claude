'use client';

import { useEffect, useState, type FormEvent } from 'react';
import { FormField } from '@/components/FormField';
import { FreshTotpDialog } from '@/components/FreshTotpDialog';

export interface ReasonDialogCopy {
  title: string;
  description: string;
  reasonLabel: string;
  totpTitle: string;
}

// Defaults are the installation-revoke wording; the outbox discard passes its own, so the two-step flow exists once.
const REVOKE_COPY: ReasonDialogCopy = {
  title: 'Opoziv instalacije',
  description: 'Opozvana instalacija više ne dobija licence i ne može se vratiti. Razlog se upisuje u evidenciju.',
  reasonLabel: 'Razlog opoziva',
  totpTitle: 'Potvrda opoziva instalacije',
};

/**
 * Two steps: the reason (the API wants 1-500 characters and records it in the audit trail), then a fresh TOTP.
 * `onRevoke` may throw: the TOTP dialog shows the message and stays open for another code. A caller that wants to
 * close both dialogs (success, or an outcome like `already_revoked` that a new code cannot fix) calls `onClose`.
 */
export function RevokeDialog({
  open,
  onRevoke,
  onClose,
  copy = REVOKE_COPY,
}: {
  open: boolean;
  onRevoke: (reason: string, totp: string) => Promise<void>;
  onClose: () => void;
  copy?: ReasonDialogCopy;
}) {
  const [reason, setReason] = useState('');
  const [reasonError, setReasonError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);

  // Stays mounted while closed, so a finished attempt must not leave the next one on the TOTP step with an old reason.
  useEffect(() => {
    if (!open) {
      setReason('');
      setReasonError(null);
      setConfirming(false);
    }
  }, [open]);

  function close() {
    setReason('');
    setReasonError(null);
    setConfirming(false);
    onClose();
  }

  function next(event: FormEvent) {
    event.preventDefault();
    const trimmed = reason.trim();
    if (!trimmed) return setReasonError('Razlog je obavezan.');
    if (trimmed.length > 500) return setReasonError('Razlog može imati najviše 500 znakova.');
    setReasonError(null);
    setConfirming(true);
  }

  return (
    <>
      {open && !confirming && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm">
          <form
            noValidate
            role="dialog"
            aria-modal="true"
            aria-label={copy.title}
            onSubmit={next}
            className="w-full max-w-md space-y-4 rounded-xl border border-gray-200 bg-white p-6 text-gray-900 shadow-2xl dark:border-gray-700 dark:bg-gray-900 dark:text-gray-100"
          >
            <h2 className="text-lg font-semibold">{copy.title}</h2>
            <p className="text-sm text-gray-600 dark:text-gray-300">
              {copy.description}
            </p>
            <FormField label={copy.reasonLabel} error={reasonError}>
              {(p) => (
                <textarea
                  {...p}
                  rows={3}
                  maxLength={500}
                  value={reason}
                  onChange={(e) => setReason(e.target.value)}
                  className="w-full rounded-md border border-gray-300 px-3 py-2 text-sm dark:border-gray-600 dark:bg-gray-800"
                />
              )}
            </FormField>
            <div className="flex justify-end gap-2">
              <button type="button" onClick={close} className="rounded-md border px-3 py-2 text-sm">
                Otkaži
              </button>
              <button type="submit" className="rounded-md bg-red-600 px-4 py-2 text-sm font-medium text-white">
                Nastavi
              </button>
            </div>
          </form>
        </div>
      )}
      <FreshTotpDialog
        open={open && confirming}
        title={copy.totpTitle}
        // Back to the reason step rather than closing, so a typed reason is not lost.
        onCancel={() => setConfirming(false)}
        onConfirm={(totp) => onRevoke(reason.trim(), totp)}
      />
    </>
  );
}
