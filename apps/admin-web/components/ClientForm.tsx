'use client';

import { useRef, useState, type FormEvent } from 'react';
import { FormField } from '@/components/FormField';
import { ApiError } from '@/lib/api';
import type { ClientInput } from '@/hooks/useClients';
import type { Client } from '@/lib/schemas';

type FieldKey = 'name' | 'legalName' | 'pib' | 'registrationNumber' | 'address' | 'contactEmail' | 'sefId' | 'notes';

// Which field an API error code belongs to. A code missing here is shown as a form-level alert with the
// message exactly as received, so a new server-side code is visible rather than swallowed.
const ERROR_CODE_FIELD: Record<string, FieldKey> = {
  invalid_pib: 'pib',
};

const EMPTY: Record<FieldKey, string> = {
  name: '',
  legalName: '',
  pib: '',
  registrationNumber: '',
  address: '',
  contactEmail: '',
  sefId: '',
  notes: '',
};

const inputClass = 'w-full rounded-md border border-gray-300 px-3 py-2 text-sm dark:border-gray-600 dark:bg-gray-800';

export function ClientForm({
  initial,
  submitLabel,
  onSubmit,
  onCancel,
}: {
  initial?: Client;
  submitLabel: string;
  /** Rejects with the ApiError of a refused request; the form binds it to a field or shows it. */
  onSubmit: (values: ClientInput) => Promise<unknown>;
  onCancel?: () => void;
}) {
  const [values, setValues] = useState<Record<FieldKey, string>>(() =>
    initial
      ? {
          name: initial.name,
          legalName: initial.legalName ?? '',
          pib: initial.pib ?? '',
          registrationNumber: initial.registrationNumber ?? '',
          address: initial.address ?? '',
          contactEmail: initial.contactEmail ?? '',
          sefId: initial.sefId ?? '',
          notes: initial.notes ?? '',
        }
      : EMPTY
  );
  const [fieldError, setFieldError] = useState<{ field: FieldKey; message: string } | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  // A ref, not state: a second click can arrive before React has rendered the disabled button.
  const inFlight = useRef(false);

  const set = (key: FieldKey) => (e: { target: { value: string } }) => {
    setValues((v) => ({ ...v, [key]: e.target.value }));
    if (fieldError?.field === key) setFieldError(null);
  };
  const errorFor = (key: FieldKey) => (fieldError?.field === key ? fieldError.message : null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (inFlight.current) return;
    setFormError(null);
    setFieldError(null);
    const name = values.name.trim();
    if (!name) {
      setFieldError({ field: 'name', message: 'Naziv je obavezan.' });
      return;
    }
    // On edit every field is sent, so a cleared one is blanked (the API stores blank as null); on create blanks are omitted.
    const body: ClientInput = { name };
    for (const key of Object.keys(EMPTY) as FieldKey[]) {
      if (key === 'name') continue;
      const text = values[key].trim();
      if (initial || text) body[key] = text;
    }
    inFlight.current = true;
    setPending(true);
    try {
      await onSubmit(body);
    } catch (err) {
      const code = err instanceof ApiError ? err.code : undefined;
      const message = err instanceof Error ? err.message : 'Došlo je do greške.';
      const field = code ? ERROR_CODE_FIELD[code] : undefined;
      if (field) setFieldError({ field, message });
      else setFormError(message);
    } finally {
      inFlight.current = false;
      setPending(false);
    }
  }

  return (
    <form onSubmit={submit} noValidate className="space-y-4 rounded-lg border border-gray-200 p-4 dark:border-gray-700">
      {formError && (
        <p role="alert" className="rounded-md border border-red-300 bg-red-50 p-3 text-sm text-red-800 dark:bg-red-900/30 dark:text-red-200">
          {formError}
        </p>
      )}
      <div className="grid gap-4 sm:grid-cols-2">
        <FormField label="Naziv" error={errorFor('name')}>
          {(p) => <input {...p} value={values.name} onChange={set('name')} maxLength={200} className={inputClass} />}
        </FormField>
        <FormField label="Pravno lice" error={errorFor('legalName')}>
          {(p) => <input {...p} value={values.legalName} onChange={set('legalName')} maxLength={300} className={inputClass} />}
        </FormField>
        <FormField label="PIB" error={errorFor('pib')} hint="9 cifara">
          {(p) => <input {...p} value={values.pib} onChange={set('pib')} inputMode="numeric" className={inputClass} />}
        </FormField>
        <FormField label="Matični broj" error={errorFor('registrationNumber')}>
          {(p) => (
            <input {...p} value={values.registrationNumber} onChange={set('registrationNumber')} maxLength={50} className={inputClass} />
          )}
        </FormField>
        <FormField label="Adresa" error={errorFor('address')}>
          {(p) => <input {...p} value={values.address} onChange={set('address')} maxLength={500} className={inputClass} />}
        </FormField>
        <FormField label="E-pošta" error={errorFor('contactEmail')}>
          {(p) => <input {...p} type="email" value={values.contactEmail} onChange={set('contactEmail')} className={inputClass} />}
        </FormField>
        <FormField label="SEF id" error={errorFor('sefId')}>
          {(p) => <input {...p} value={values.sefId} onChange={set('sefId')} maxLength={100} className={inputClass} />}
        </FormField>
      </div>
      <FormField label="Beleške" error={errorFor('notes')}>
        {(p) => <textarea {...p} value={values.notes} onChange={set('notes')} rows={3} maxLength={5000} className={inputClass} />}
      </FormField>
      <div className="flex justify-end gap-2">
        {onCancel && (
          <button type="button" onClick={onCancel} disabled={pending} className="rounded-md border px-3 py-2 text-sm">
            Otkaži
          </button>
        )}
        <button
          type="submit"
          disabled={pending}
          className="rounded-md bg-primary-600 px-4 py-2 text-sm font-medium text-white disabled:opacity-50"
        >
          {submitLabel}
        </button>
      </div>
    </form>
  );
}

export default ClientForm;
