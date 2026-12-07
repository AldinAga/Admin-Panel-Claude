'use client';

import { useRef, useState, type FormEvent } from 'react';
import { useRouter } from 'next/navigation';
import { ModalShell, actionsClass, primaryButtonClass, secondaryButtonClass } from '@/components/ModalShell';
import { useCreateInvoice } from '@/hooks/useInvoices';
import { belgradeDay, formatDate } from '@/lib/format';

type Mode = 'next' | 'renew';

const MODES: { value: Mode; title: string; hint: string }[] = [
  { value: 'next', title: 'Sledeći period', hint: 'Period počinje kada završava tekući. Za pretplate koje su u toku.' },
  { value: 'renew', title: 'Obnova', hint: 'Period počinje danas. Za pretplate kojima je period istekao.' },
];

/**
 * Issues one invoice for a subscription. The period shown is for display only: the server computes the real one
 * (its length comes from the plan), and answers `invoice_exists` when that period already has a live invoice.
 */
export function InvoiceCreateDialog({
  subscriptionId,
  currentPeriodEnd,
  onClose,
}: {
  subscriptionId: string;
  currentPeriodEnd: string | null;
  onClose: () => void;
}) {
  const router = useRouter();
  const create = useCreateInvoice();
  const [mode, setMode] = useState<Mode>('next');
  const [error, setError] = useState<string | null>(null);
  // A ref, not state: the second click of a double click lands before React renders the disabled button.
  const inFlight = useRef(false);

  const start = mode === 'next' ? formatDate(currentPeriodEnd) : formatDate(belgradeDay());

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (inFlight.current) return;
    inFlight.current = true;
    setError(null);
    try {
      const invoice = await create.mutateAsync({ subscriptionId, mode });
      router.push(`/invoices/${invoice.id}`);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Faktura nije izdata.');
    } finally {
      inFlight.current = false;
    }
  }

  return (
    <ModalShell label="Izdaj fakturu" noValidate onSubmit={submit}>
      <h2>Izdaj fakturu</h2>
      <fieldset className="space-y-2">
        <legend className="text-sm font-medium">Vrsta fakture</legend>
        {MODES.map((m) => (
          <label key={m.value} className="flex items-start gap-2 text-sm">
            <input type="radio" name="invoice-mode" value={m.value} checked={mode === m.value} onChange={() => setMode(m.value)} />
            <span>
              <strong>{m.title}</strong>. {m.hint}
            </span>
          </label>
        ))}
      </fieldset>
      <p className="text-sm text-soft">Period počinje {start}. Dužinu perioda određuje plan.</p>
      {error && (
        <p role="alert" className="text-sm text-error">
          {error}
        </p>
      )}
      <div className={actionsClass}>
        <button type="button" onClick={onClose} className={secondaryButtonClass}>
          Otkaži
        </button>
        <button type="submit" disabled={create.isPending} className={primaryButtonClass}>
          Izdaj fakturu
        </button>
      </div>
    </ModalShell>
  );
}
