'use client';

import { useEffect, useState, type FormEvent } from 'react';
import { FormField } from '@/components/FormField';
import { FreshTotpDialog } from '@/components/FreshTotpDialog';
import { ModalShell, actionsClass, inputClass, primaryButtonClass, secondaryButtonClass } from '@/components/ModalShell';
import { useIssueCreditNote } from '@/hooks/useInvoices';
import { formatMoney, toMinor } from '@/lib/money';

/** `120000` -> `1200,00`: the form accepts the same notation back (toMinor). */
const plain = (minor: number) => formatMoney(minor, 'RSD').replace(' RSD', '').replace(/\./g, '');

/**
 * Knjižno odobrenje: amount (prefilled with what can still be credited) and reason, then a fresh TOTP like a void.
 * The server holds the real cap; the check here only saves a round trip.
 */
export function CreditNoteDialog({
  invoiceId,
  maxMinor,
  open,
  onClose,
  onDone,
}: {
  invoiceId: string;
  maxMinor: number;
  open: boolean;
  onClose: () => void;
  onDone: (number: string) => void;
}) {
  const issue = useIssueCreditNote(invoiceId);
  const [amount, setAmount] = useState(plain(maxMinor));
  const [reason, setReason] = useState('');
  const [amountError, setAmountError] = useState<string | null>(null);
  const [reasonError, setReasonError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [minor, setMinor] = useState(0);

  // Stays mounted while closed: every opening starts from the current remainder and an empty reason.
  useEffect(() => {
    if (open) setAmount(plain(maxMinor));
    else {
      setReason('');
      setAmountError(null);
      setReasonError(null);
      setConfirming(false);
    }
  }, [open, maxMinor]);

  function next(event: FormEvent) {
    event.preventDefault();
    let parsed = 0;
    let failed = false;
    try {
      parsed = toMinor(amount);
    } catch (err) {
      setAmountError(err instanceof Error ? err.message : 'Neispravan iznos.');
      failed = true;
    }
    if (!failed && parsed <= 0) {
      setAmountError('Iznos mora biti veći od nule.');
      failed = true;
    } else if (!failed && parsed > maxMinor) {
      setAmountError(`Iznos može biti najviše ${formatMoney(maxMinor, 'RSD')}.`);
      failed = true;
    } else if (!failed) setAmountError(null);
    const trimmed = reason.trim();
    if (!trimmed) {
      setReasonError('Razlog je obavezan.');
      failed = true;
    } else if (trimmed.length > 500) {
      setReasonError('Razlog može imati najviše 500 znakova.');
      failed = true;
    } else setReasonError(null);
    if (failed) return;
    setMinor(parsed);
    setConfirming(true);
  }

  async function run(totp: string) {
    const note = await issue.mutateAsync({ amountMinor: minor, reason: reason.trim(), totp });
    onDone(note.number);
    onClose();
  }

  return (
    <>
      {open && !confirming && (
        <ModalShell label="Knjižno odobrenje" noValidate onSubmit={next}>
          <h2>Knjižno odobrenje</h2>
          <p className="text-soft text-sm">
            Knjižno odobrenje umanjuje iznos fakture i dobija sopstveni broj. Ako je faktura već plaćena, višak postaje preplata klijenta koju možete
            rasporediti na drugu fakturu. Razlog se upisuje u evidenciju.
          </p>
          <FormField label="Iznos odobrenja" error={amountError} hint={`Najviše ${formatMoney(maxMinor, 'RSD')}`}>
            {(p) => <input {...p} inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} className={inputClass} />}
          </FormField>
          <FormField label="Razlog odobrenja" error={reasonError}>
            {(p) => <textarea {...p} rows={3} maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} className={inputClass} />}
          </FormField>
          <div className={actionsClass}>
            <button type="button" onClick={onClose} className={secondaryButtonClass}>
              Otkaži
            </button>
            <button type="submit" className={primaryButtonClass}>
              Nastavi
            </button>
          </div>
        </ModalShell>
      )}
      <FreshTotpDialog open={open && confirming} title="Potvrda knjižnog odobrenja" onCancel={() => setConfirming(false)} onConfirm={run} />
    </>
  );
}
