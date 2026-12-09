'use client';

import { useRef, useState, type FormEvent } from 'react';
import { FormField } from '@/components/FormField';
import { ModalShell, actionsClass, inputClass, primaryButtonClass, secondaryButtonClass } from '@/components/ModalShell';
import { minorToInput, openMinor } from '@/components/PaymentDialog';
import { useAllocateCredit, useOpenInvoices } from '@/hooks/usePayments';
import { formatMoney, toMinor } from '@/lib/money';
import type { Payment } from '@/lib/schemas';

/** F9: the operator moves a payment's credit onto one open invoice; nothing is allocated automatically. */
export function AllocateCreditDialog({ payment, onClose }: { payment: Payment; onClose: () => void }) {
  const credit = payment.amountMinor - payment.allocatedMinor;
  const [invoiceId, setInvoiceId] = useState('');
  const [amount, setAmount] = useState('');
  const [formError, setFormError] = useState<string | null>(null);
  const invoices = useOpenInvoices(payment.clientId);
  const allocate = useAllocateCredit(payment.id);
  const inFlight = useRef(false);
  const rows = (invoices.data?.items ?? []).filter((i) => i.currency === payment.currency);

  function choose(id: string) {
    setInvoiceId(id);
    const inv = rows.find((i) => i.id === id);
    setAmount(inv ? minorToInput(Math.min(credit, openMinor(inv))) : '');
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (inFlight.current) return;
    setFormError(null);
    if (!invoiceId) return setFormError('Izaberite fakturu.');
    let amountMinor: number;
    try {
      amountMinor = toMinor(amount);
    } catch (err) {
      return setFormError(err instanceof Error ? err.message : 'Neispravan iznos.');
    }
    if (amountMinor <= 0) return setFormError('Iznos mora biti veći od nule.');
    if (amountMinor > credit) return setFormError('Iznos prelazi preostalu preplatu.');
    inFlight.current = true;
    try {
      await allocate.mutateAsync({ invoiceId, amountMinor });
      onClose();
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Raspodela nije evidentirana.');
    } finally {
      inFlight.current = false;
    }
  }

  return (
    <ModalShell label="Raspodela preplate" noValidate onSubmit={submit}>
      <h2>Raspodela preplate</h2>
      <p className="text-sm text-soft">Preostala preplata: {formatMoney(credit, payment.currency)}. Raspodelu radite ručno, ništa se ne raspoređuje samo.</p>
      {invoices.isLoading ? (
        <p role="status" className="text-sm text-soft">Učitavanje faktura...</p>
      ) : invoices.error ? (
        <p role="alert" className="text-sm text-error">Fakture nisu učitane.</p>
      ) : rows.length === 0 ? (
        <p className="text-sm text-soft">Klijent nema otvorenih faktura u valuti {payment.currency}.</p>
      ) : (
        <>
          <FormField label="Faktura">
            {(p) => (
              <select {...p} value={invoiceId} onChange={(e) => choose(e.target.value)} className={inputClass}>
                <option value="">Izaberite fakturu</option>
                {rows.map((i) => (
                  <option key={i.id} value={i.id}>
                    {i.number} (otvoreno {formatMoney(openMinor(i), i.currency)})
                  </option>
                ))}
              </select>
            )}
          </FormField>
          <FormField label="Iznos">
            {(p) => <input {...p} inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} className={inputClass} />}
          </FormField>
        </>
      )}
      {formError && (
        <p role="alert" className="text-sm text-error">
          {formError}
        </p>
      )}
      <div className={actionsClass}>
        <button type="button" onClick={onClose} className={secondaryButtonClass}>
          Otkaži
        </button>
        <button type="submit" disabled={allocate.isPending || rows.length === 0} className={primaryButtonClass}>
          Rasporedi
        </button>
      </div>
    </ModalShell>
  );
}

export default AllocateCreditDialog;
