'use client';

import { useEffect, useRef, useState, type FormEvent } from 'react';
import { AllocationTable, ClientPicker, UnallocatedLine, minorToInput, openMinor, parseAllocations } from '@/components/PaymentDialog';
import { ModalShell, actionsClass, primaryButtonClass, secondaryButtonClass } from '@/components/ModalShell';
import { useBankLineActions } from '@/hooks/useBankImports';
import { useOpenInvoices } from '@/hooks/usePayments';
import { formatDate } from '@/lib/format';
import { formatMoney } from '@/lib/money';
import type { BankLine, Payment } from '@/lib/schemas';

/** Posts one bank line as a payment. Amount, currency and date come from the line and cannot be edited. */
export function BankLinePostDialog({
  importId,
  line,
  onClose,
  onPosted,
}: {
  importId: string;
  line: BankLine;
  onClose: () => void;
  onPosted: (payment: Payment) => void;
}) {
  const suggestion = line.suggestedInvoice;
  const [clientId, setClientId] = useState(suggestion?.clientId ?? '');
  const [values, setValues] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const actions = useBankLineActions(importId);
  const invoices = useOpenInvoices(clientId);
  const inFlight = useRef(false);
  const prefilled = useRef(false);

  // The suggested invoice gets the whole line, or its open amount when that is smaller.
  useEffect(() => {
    if (prefilled.current || !suggestion || !invoices.data) return;
    const target = invoices.data.items.find((i) => i.id === suggestion.id);
    if (!target) return;
    prefilled.current = true;
    setValues((v) => ({ ...v, [target.id]: minorToInput(Math.min(openMinor(target), line.amountMinor)) }));
  }, [suggestion, invoices.data, line.amountMinor]);

  const split = parseAllocations(values);
  const exceeds = split.sum > line.amountMinor;

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (inFlight.current || exceeds) return;
    if (!clientId) return setError('Izaberite klijenta.');
    if (split.error) return setError(split.error);
    inFlight.current = true;
    setPending(true);
    setError(null);
    try {
      onPosted(await actions.post(line.id, { clientId, allocations: split.allocations }));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Stavka nije proknjižena.');
    } finally {
      inFlight.current = false;
      setPending(false);
    }
  }

  return (
    <ModalShell label="Proknjiži stavku izvoda" size="lg" noValidate onSubmit={submit}>
      <h2>Proknjiži stavku izvoda</h2>
      <dl className="detail-list sm:grid-cols-2">
        <div>
          <dt>Iznos</dt>
          <dd>{`Iznos stavke: ${formatMoney(line.amountMinor, line.currency)}`}</dd>
        </div>
        <div>
          <dt>Datum</dt>
          <dd>{formatDate(line.bookedOn)}</dd>
        </div>
        <div>
          <dt>Uplatilac</dt>
          <dd>{line.payerName || '—'}</dd>
        </div>
        <div>
          <dt>Poziv na broj</dt>
          <dd>{line.reference || '—'}</dd>
        </div>
        <div>
          <dt>Svrha</dt>
          <dd>{line.purpose || '—'}</dd>
        </div>
      </dl>
      <ClientPicker
        value={clientId}
        onChange={(id) => {
          setClientId(id);
          setValues({});
        }}
      />
      <AllocationTable
        clientId={clientId}
        currency={line.currency}
        values={values}
        onChange={(id, v) => setValues((cur) => ({ ...cur, [id]: v }))}
        invoices={invoices.data?.items ?? []}
        isLoading={invoices.isLoading}
        error={invoices.error}
        hasMore={Boolean(invoices.data?.nextCursor)}
      />
      <UnallocatedLine amountMinor={line.amountMinor} sum={split.sum} currency={line.currency} />
      {error && (
        <p role="alert" className="text-sm text-error">
          {error}
        </p>
      )}
      <div className={actionsClass}>
        <button type="button" onClick={onClose} disabled={pending} className={secondaryButtonClass}>
          Otkaži
        </button>
        <button type="submit" disabled={pending || exceeds} className={primaryButtonClass}>
          Proknjiži
        </button>
      </div>
    </ModalShell>
  );
}

export default BankLinePostDialog;
