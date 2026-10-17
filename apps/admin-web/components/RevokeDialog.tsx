'use client';

import { useEffect, useState, type FormEvent } from 'react';
import { FormField } from '@/components/FormField';
import { FreshTotpDialog } from '@/components/FreshTotpDialog';
import { ModalShell, actionsClass, dangerButtonClass, inputClass, secondaryButtonClass } from '@/components/ModalShell';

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
        <ModalShell label={copy.title} noValidate onSubmit={next}>
          <h2>{copy.title}</h2>
          <p className="text-soft text-sm">{copy.description}</p>
          <FormField label={copy.reasonLabel} error={reasonError}>
            {(p) => (
              <textarea {...p} rows={3} maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} className={inputClass} />
            )}
          </FormField>
          <div className={actionsClass}>
            <button type="button" onClick={close} className={secondaryButtonClass}>
              Otkaži
            </button>
            <button type="submit" className={dangerButtonClass}>
              Nastavi
            </button>
          </div>
        </ModalShell>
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
