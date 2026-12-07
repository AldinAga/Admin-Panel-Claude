'use client';

import { RevokeDialog, type ReasonDialogCopy } from '@/components/RevokeDialog';
import { useReversePayment } from '@/hooks/usePayments';

const COPY: ReasonDialogCopy = {
  title: 'Poništenje uplate',
  description:
    'Poništena uplata se više ne računa na fakture, a plaćene fakture se vraćaju na izdate. Period pretplate se ne vraća automatski. Ako treba, izmenite pretplatu ručno. Razlog se upisuje u evidenciju.',
  reasonLabel: 'Razlog poništenja',
  totpTitle: 'Potvrda poništenja uplate',
};

/** Reason, then a fresh TOTP code, through the same two-step dialog every protected action uses. */
export function ReversePaymentDialog({ open, paymentId, onClose }: { open: boolean; paymentId: string; onClose: () => void }) {
  const { reverse } = useReversePayment(paymentId);
  return (
    <RevokeDialog
      open={open}
      copy={COPY}
      onRevoke={async (reason, totp) => {
        await reverse(reason, totp);
        onClose();
      }}
      onClose={onClose}
    />
  );
}

export default ReversePaymentDialog;
