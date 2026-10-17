'use client';

import { useRef, useState, type ReactNode } from 'react';
import { ModalShell, actionsClass, primaryButtonClass, secondaryButtonClass } from '@/components/ModalShell';

/** Plain yes/no confirmation. For TOTP-protected actions use FreshTotpDialog instead. */
export function ConfirmDialog({
  open,
  title,
  message,
  confirmLabel = 'Potvrdi',
  onConfirm,
  onCancel,
}: {
  open: boolean;
  title: string;
  message: ReactNode;
  confirmLabel?: string;
  onConfirm: () => Promise<void> | void;
  onCancel: () => void;
}) {
  const [pending, setPending] = useState(false);
  // A ref, not state, guards the double click: the second click can land before React re-renders the disabled button.
  const inFlight = useRef(false);

  if (!open) return null;

  async function confirm() {
    if (inFlight.current) return;
    inFlight.current = true;
    setPending(true);
    try {
      await onConfirm();
    } finally {
      inFlight.current = false;
      setPending(false);
    }
  }

  return (
    <ModalShell label={title}>
      <h2>{title}</h2>
      <div className="text-sm">{message}</div>
      <div className={actionsClass}>
        <button type="button" onClick={onCancel} disabled={pending} className={secondaryButtonClass}>
          Otkaži
        </button>
        <button type="button" onClick={confirm} disabled={pending} className={primaryButtonClass}>
          {confirmLabel}
        </button>
      </div>
    </ModalShell>
  );
}
