'use client';

import { useEffect, useRef, useState, type FormEvent } from 'react';
import { FormField } from '@/components/FormField';
import { ModalShell, actionsClass, inputClass, primaryButtonClass, secondaryButtonClass } from '@/components/ModalShell';
import { useClient, useClientSearch, useClients } from '@/hooks/useClients';
import { useCreatePayment, useOpenInvoices } from '@/hooks/usePayments';
import { formatDate } from '@/lib/format';
import { formatMoney, toMinor } from '@/lib/money';
import type { InvoiceListItem, Payment } from '@/lib/schemas';

type Currency = 'RSD' | 'EUR';

export const openMinor = (i: InvoiceListItem) => i.totalMinor - i.paidMinor;

/** `100000` -> `1.000,00`: the form toMinor reads back, so a prefilled field round-trips. */
export const minorToInput = (minor: number) => formatMoney(minor, 'RSD').replace(/ RSD$/, '');

/** Local calendar date as YYYY-MM-DD, the value `<input type="date">` uses. */
export function todayInput(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** Reads the per-invoice amounts. `error` is the first unreadable one; `sum` counts only the readable ones. */
export function parseAllocations(values: Record<string, string>): {
  allocations: { invoiceId: string; amountMinor: number }[];
  sum: number;
  error: string | null;
} {
  const allocations: { invoiceId: string; amountMinor: number }[] = [];
  let error: string | null = null;
  let sum = 0;
  for (const [invoiceId, raw] of Object.entries(values)) {
    if (raw.trim() === '') continue;
    try {
      const amountMinor = toMinor(raw);
      if (amountMinor <= 0) throw new Error('Iznos mora biti veći od nule.');
      allocations.push({ invoiceId, amountMinor });
      sum += amountMinor;
    } catch (err) {
      error ??= err instanceof Error ? err.message : 'Neispravan iznos.';
    }
  }
  return { allocations, sum, error };
}

/** Waits for the typing to pause before the value is used for a request. */
function useDebounced(value: string, ms = 250): string {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setSettled(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return settled;
}

/** Client chooser over the active clients. Typing asks the server (`q`), so a client beyond the first page is found too. */
export function ClientPicker({ value, onChange, disabled }: { value: string; onChange: (id: string) => void; disabled?: boolean }) {
  const [filter, setFilter] = useState('');
  const term = useDebounced(filter.trim());
  const list = useClients('active');
  const search = useClientSearch(term);
  const { isLoading, error } = term ? search : list;
  const data = term ? search.data : list.data;
  const { data: chosen } = useClient(value);
  const items = [...(data?.items ?? [])];
  // A prefilled client that is archived or beyond the first page still has to be selectable.
  if (chosen && !items.some((c) => c.id === chosen.id)) items.unshift(chosen);
  return (
    <div className="space-y-2">
      <FormField label="Pretraga klijenata">
        {(p) => <input {...p} type="search" value={filter} disabled={disabled} onChange={(e) => setFilter(e.target.value)} className={inputClass} />}
      </FormField>
      <FormField label="Klijent" error={error ? 'Klijenti nisu učitani.' : null}>
        {(p) => (
          <select {...p} value={value} disabled={disabled || isLoading} onChange={(e) => onChange(e.target.value)} className={inputClass}>
            <option value="">Izaberite klijenta</option>
            {items.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
        )}
      </FormField>
    </div>
  );
}

/** One amount field per open invoice of the chosen client in the chosen currency. */
export function AllocationTable({
  clientId,
  currency,
  values,
  onChange,
  invoices,
  isLoading,
  error,
  hasMore = false,
}: {
  clientId: string;
  currency: Currency;
  values: Record<string, string>;
  onChange: (invoiceId: string, value: string) => void;
  invoices: InvoiceListItem[];
  isLoading: boolean;
  error: unknown;
  hasMore?: boolean;
}) {
  if (!clientId) return <p className="text-sm text-soft">Izaberite klijenta da biste videli otvorene fakture.</p>;
  if (isLoading) return <p role="status" className="text-sm text-soft">Učitavanje faktura...</p>;
  if (error) return <p role="alert" className="text-sm text-error">Fakture nisu učitane.</p>;
  const rows = invoices.filter((i) => i.currency === currency);
  if (rows.length === 0) return <p className="text-sm text-soft">Klijent nema otvorenih faktura u valuti {currency}. Uplata ostaje kao preplata.</p>;
  return (
    <>
    <table className="data-table" aria-label="Raspodela po fakturama">
      <thead>
        <tr>
          <th scope="col">Faktura</th>
          <th scope="col">Dospeva</th>
          <th scope="col">Otvoreno</th>
          <th scope="col">Raspoređeno</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((i) => (
          <tr key={i.id}>
            <td>{i.number}</td>
            <td>{formatDate(i.dueDate)}</td>
            <td>{formatMoney(openMinor(i), i.currency)}</td>
            <td>
              <input
                aria-label={`Raspoređeno na fakturu ${i.number}`}
                inputMode="decimal"
                value={values[i.id] ?? ''}
                onChange={(e) => onChange(i.id, e.target.value)}
                className={inputClass}
              />
            </td>
          </tr>
        ))}
      </tbody>
    </table>
    {hasMore && (
      <p className="text-sm text-soft">Klijent ima više otvorenih faktura nego što je prikazano. Preostale evidentirajte posebnom uplatom nakon ove.</p>
    )}
    </>
  );
}

/** The running balance under the table; negative means the split is larger than the amount. */
export function UnallocatedLine({ amountMinor, sum, currency }: { amountMinor: number | null; sum: number; currency: Currency }) {
  if (amountMinor === null) return null;
  const left = amountMinor - sum;
  return (
    <p className={`text-sm ${left < 0 ? 'text-error' : ''}`} role={left < 0 ? 'alert' : undefined}>
      {left < 0
        ? `Raspoređeno je više od iznosa za ${formatMoney(-left, currency)}.`
        : `Neraspoređeno: ${formatMoney(left, currency)}`}
    </p>
  );
}

function readAmount(raw: string): { minor: number | null; error: string | null } {
  if (raw.trim() === '') return { minor: null, error: null };
  try {
    return { minor: toMinor(raw), error: null };
  } catch (err) {
    return { minor: null, error: err instanceof Error ? err.message : 'Neispravan iznos.' };
  }
}

export function PaymentDialog({
  onClose,
  onCreated,
  initialClientId = '',
  initialInvoiceId = '',
}: {
  onClose: () => void;
  onCreated: (payment: Payment) => void;
  initialClientId?: string;
  initialInvoiceId?: string;
}) {
  const [clientId, setClientId] = useState(initialClientId);
  const [amount, setAmount] = useState('');
  const [currency, setCurrency] = useState<Currency>('RSD');
  const [receivedOn, setReceivedOn] = useState(todayInput);
  const [reference, setReference] = useState('');
  const [note, setNote] = useState('');
  const [values, setValues] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState<string | null>(null);
  const create = useCreatePayment();
  const invoices = useOpenInvoices(clientId);
  // Ref guard: a double click submits twice before the disabled state renders.
  const inFlight = useRef(false);
  const prefilled = useRef(false);

  // Once the invoices of the prefilled client are in, take the currency and open amount of the chosen one.
  useEffect(() => {
    if (prefilled.current || !initialInvoiceId || !invoices.data) return;
    const target = invoices.data.items.find((i) => i.id === initialInvoiceId);
    if (!target) return;
    prefilled.current = true;
    setCurrency(target.currency);
    setValues((v) => ({ ...v, [target.id]: minorToInput(openMinor(target)) }));
    setAmount((a) => (a === '' ? minorToInput(openMinor(target)) : a));
  }, [initialInvoiceId, invoices.data]);

  const amountRead = readAmount(amount);
  const split = parseAllocations(values);
  const exceeds = amountRead.minor !== null && split.sum > amountRead.minor;

  function changeClient(id: string) {
    setClientId(id);
    setValues({});
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (inFlight.current || exceeds) return;
    setFormError(null);
    if (!clientId) return setFormError('Izaberite klijenta.');
    // An unreadable amount already shows its own message under the field.
    if (amountRead.minor === null) return setFormError(amountRead.error ? null : 'Iznos je obavezan.');
    if (amountRead.minor <= 0) return setFormError('Iznos mora biti veći od nule.');
    if (!receivedOn || receivedOn > todayInput()) return setFormError('Datum uplate ne može biti u budućnosti.');
    if (split.error) return setFormError(split.error);
    inFlight.current = true;
    try {
      const payment = await create.mutateAsync({
        clientId,
        amountMinor: amountRead.minor,
        currency,
        receivedOn,
        ...(reference.trim() ? { reference: reference.trim() } : {}),
        ...(note.trim() ? { note: note.trim() } : {}),
        allocations: split.allocations,
      });
      onCreated(payment);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Uplata nije evidentirana.');
    } finally {
      inFlight.current = false;
    }
  }

  return (
    <ModalShell label="Nova uplata" size="lg" noValidate onSubmit={submit}>
      <h2>Nova uplata</h2>
      <ClientPicker value={clientId} onChange={changeClient} />
      <div className="grid gap-3 sm:grid-cols-2">
        <FormField label="Iznos" error={amountRead.error}>
          {(p) => <input {...p} inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} className={inputClass} />}
        </FormField>
        <FormField label="Valuta">
          {(p) => (
            <select {...p} value={currency} onChange={(e) => { setCurrency(e.target.value as Currency); setValues({}); }} className={inputClass}>
              <option value="RSD">RSD</option>
              <option value="EUR">EUR</option>
            </select>
          )}
        </FormField>
        <FormField label="Datum uplate">
          {(p) => <input {...p} type="date" max={todayInput()} value={receivedOn} onChange={(e) => setReceivedOn(e.target.value)} className={inputClass} />}
        </FormField>
        <FormField label="Poziv na broj">
          {(p) => <input {...p} maxLength={100} value={reference} onChange={(e) => setReference(e.target.value)} className={inputClass} />}
        </FormField>
      </div>
      <FormField label="Napomena">
        {(p) => <input {...p} maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} className={inputClass} />}
      </FormField>
      <AllocationTable
        clientId={clientId}
        currency={currency}
        values={values}
        onChange={(id, v) => setValues((cur) => ({ ...cur, [id]: v }))}
        invoices={invoices.data?.items ?? []}
        isLoading={invoices.isLoading}
        error={invoices.error}
        hasMore={Boolean(invoices.data?.nextCursor)}
      />
      <UnallocatedLine amountMinor={amountRead.minor} sum={split.sum} currency={currency} />
      {formError && (
        <p role="alert" className="text-sm text-error">
          {formError}
        </p>
      )}
      <div className={actionsClass}>
        <button type="button" onClick={onClose} className={secondaryButtonClass}>
          Otkaži
        </button>
        <button type="submit" disabled={create.isPending || exceeds} className={primaryButtonClass}>
          Evidentiraj uplatu
        </button>
      </div>
    </ModalShell>
  );
}

export default PaymentDialog;
