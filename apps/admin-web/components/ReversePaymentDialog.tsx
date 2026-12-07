'use client';

import { RevokeDialog, type ReasonDialogCopy } from '@/components/RevokeDialog';
import { useReversePayment } from '@/hooks/usePayments';
import { ApiError } from '@/lib/api';

const COPY: ReasonDialogCopy = {
  title: 'Poništenje uplate',
  description:
    'Poništena uplata se više ne računa na fakture, a plaćene fakture se vraćaju na izdate. Ako je uplata proknjižena iz bankovnog izvoda, ta stavka izvoda ponovo postaje otvorena i može se opet proknjižiti. Period pretplate se ne vraća automatski. Ako treba, izmenite pretplatu ručno. Razlog se upisuje u evidenciju.',
  reasonLabel: 'Razlog poništenja',
  totpTitle: 'Potvrda poništenja uplate',
};

/**
 * Reason, then a fresh TOTP code, through the same two-step dialog every protected action uses. A 409 (someone
 * reversed the payment already) is not something a new code can fix, so it closes the dialog and goes to the page.
 */
export function ReversePaymentDialog({
  open,
  paymentId,
  onClose,
  onRefused,
}: {
  open: boolean;
  paymentId: string;
  onClose: () => void;
  onRefused?: (message: string) => void;
}) {
  const { reverse } = useReversePayment(paymentId);
  return (
    <RevokeDialog
      open={open}
      copy={COPY}
      onRevoke={async (reason, totp) => {
        try {
          await reverse(reason, totp);
        } catch (err) {
          if (err instanceof ApiError && err.status === 409) {
            onRefused?.(err.message);
            onClose();
            return;
          }
          throw err;
        }
        onClose();
      }}
      onClose={onClose}
    />
  );
}

export default ReversePaymentDialog;
