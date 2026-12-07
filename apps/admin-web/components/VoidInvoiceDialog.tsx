'use client';

import { RevokeDialog, type ReasonDialogCopy } from '@/components/RevokeDialog';
import { useVoidInvoice } from '@/hooks/useInvoices';
import { ApiError } from '@/lib/api';

const COPY: ReasonDialogCopy = {
  title: 'Storno fakture',
  description:
    'Stornirana faktura zadržava svoj broj i ne može se vratiti. Storno nije moguć ako je faktura plaćena ili već poslata u SEF. Razlog se upisuje u evidenciju.',
  reasonLabel: 'Razlog storniranja',
  totpTitle: 'Potvrda storniranja fakture',
};

/**
 * Reason, then a fresh TOTP, through the shared two-step dialog. A 409 (the invoice got locked since the page was
 * read) is not something a new code can fix, so it closes the dialog and goes to the page, which shows it inline.
 */
export function VoidInvoiceDialog({
  invoiceId,
  open,
  onClose,
  onDone,
  onLocked,
}: {
  invoiceId: string;
  open: boolean;
  onClose: () => void;
  onDone: () => void;
  onLocked: (message: string) => void;
}) {
  const voidInvoice = useVoidInvoice(invoiceId);

  async function run(reason: string, totp: string) {
    try {
      await voidInvoice.mutateAsync({ reason, totp });
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        onLocked(err.message);
        onClose();
        return;
      }
      throw err;
    }
    onDone();
    onClose();
  }

  return <RevokeDialog open={open} onRevoke={run} onClose={onClose} copy={COPY} />;
}
