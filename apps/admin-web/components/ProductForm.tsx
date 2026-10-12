'use client';

import { useRef, useState, type FormEvent } from 'react';
import { FormField } from '@/components/FormField';
import { ApiError } from '@/lib/api';
import type { ProductInput } from '@/hooks/useProducts';
import type { Product } from '@/lib/schemas';

type FieldKey = 'key' | 'name' | 'leaseDays' | 'graceDays' | 'deliveryKinds';

// Which field an API error code belongs to; anything else is a form-level alert with the message as received.
const ERROR_CODE_FIELD: Record<string, FieldKey> = {
  invalid_product_key: 'key',
  product_key_taken: 'key',
  lease_grace_too_long: 'graceDays',
};

const DELIVERY_KINDS = [
  { value: 'on_prem', label: 'Na lokaciji klijenta' },
  { value: 'hosted', label: 'Hostovano' },
];

const inputClass = 'w-full rounded-md border border-gray-300 px-3 py-2 text-sm dark:border-gray-600 dark:bg-gray-800';

export function ProductForm({
  initial,
  submitLabel,
  onSubmit,
  onCancel,
}: {
  initial?: Product;
  submitLabel: string;
  /** Rejects with the ApiError of a refused request; the form binds it to a field or shows it. */
  onSubmit: (values: ProductInput) => Promise<unknown>;
  onCancel?: () => void;
}) {
  const [key, setKey] = useState(initial?.key ?? '');
  const [name, setName] = useState(initial?.name ?? '');
  const [expiryMode, setExpiryMode] = useState(initial?.defaultExpiryMode ?? 'hard_lock');
  const [kinds, setKinds] = useState<string[]>(initial?.deliveryKinds ?? ['on_prem']);
  const [leaseDays, setLeaseDays] = useState(String(initial?.leaseDays ?? 30));
  const [graceDays, setGraceDays] = useState(String(initial?.graceDays ?? 7));
  const [fieldError, setFieldError] = useState<{ field: FieldKey; message: string } | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  // A ref, not state: a second click can arrive before React has rendered the disabled button.
  const inFlight = useRef(false);

  const errorFor = (field: FieldKey) => (fieldError?.field === field ? fieldError.message : null);
  const clear = (field: FieldKey) => {
    if (fieldError?.field === field) setFieldError(null);
  };

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (inFlight.current) return;
    setFormError(null);
    setFieldError(null);

    if (!initial && !key.trim()) return setFieldError({ field: 'key', message: 'Ključ je obavezan.' });
    if (!name.trim()) return setFieldError({ field: 'name', message: 'Naziv je obavezan.' });
    if (kinds.length === 0) {
      return setFieldError({ field: 'deliveryKinds', message: 'Izaberite bar jedan način isporuke.' });
    }
    // The 1-90 / 0-60 bounds and their sum are the API's call; here only "is it a whole number".
    if (!/^\d+$/.test(leaseDays.trim())) {
      return setFieldError({ field: 'leaseDays', message: 'Zakup mora biti ceo broj dana.' });
    }
    if (!/^\d+$/.test(graceDays.trim())) {
      return setFieldError({ field: 'graceDays', message: 'Odlaganje mora biti ceo broj dana.' });
    }

    const body: ProductInput = {
      name: name.trim(),
      defaultExpiryMode: expiryMode,
      deliveryKinds: kinds,
      leaseDays: Number(leaseDays),
      graceDays: Number(graceDays),
    };
    // The key is immutable after creation: the API refuses a PATCH that mentions it.
    if (!initial) body.key = key.trim();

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
        {!initial && (
          <FormField label="Ključ" error={errorFor('key')} hint="Mala slova, cifre i donja crta; ne menja se kasnije">
            {(p) => (
              <input
                {...p}
                value={key}
                onChange={(e) => {
                  setKey(e.target.value);
                  clear('key');
                }}
                maxLength={32}
                className={inputClass}
              />
            )}
          </FormField>
        )}
        <FormField label="Naziv" error={errorFor('name')}>
          {(p) => (
            <input
              {...p}
              value={name}
              onChange={(e) => {
                setName(e.target.value);
                clear('name');
              }}
              maxLength={200}
              className={inputClass}
            />
          )}
        </FormField>
        <FormField label="Režim isteka">
          {(p) => (
            <select {...p} value={expiryMode} onChange={(e) => setExpiryMode(e.target.value)} className={inputClass}>
              <option value="hard_lock">Zaključavanje</option>
              <option value="safe_mode">Siguran režim</option>
            </select>
          )}
        </FormField>
        <FormField label="Zakup (dana)" error={errorFor('leaseDays')} hint="1 do 90">
          {(p) => (
            <input
              {...p}
              value={leaseDays}
              onChange={(e) => {
                setLeaseDays(e.target.value);
                clear('leaseDays');
              }}
              inputMode="numeric"
              className={inputClass}
            />
          )}
        </FormField>
        <FormField label="Odlaganje (dana)" error={errorFor('graceDays')} hint="0 do 60; zakup i odlaganje zajedno najviše 90">
          {(p) => (
            <input
              {...p}
              value={graceDays}
              onChange={(e) => {
                setGraceDays(e.target.value);
                clear('graceDays');
              }}
              inputMode="numeric"
              className={inputClass}
            />
          )}
        </FormField>
      </div>
      <fieldset className="space-y-1">
        <legend className="text-sm font-medium">Način isporuke</legend>
        {DELIVERY_KINDS.map((k) => (
          <label key={k.value} className="mr-4 inline-flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={kinds.includes(k.value)}
              onChange={(e) => {
                setKinds((cur) => (e.target.checked ? [...cur, k.value] : cur.filter((v) => v !== k.value)));
                clear('deliveryKinds');
              }}
            />
            {k.label}
          </label>
        ))}
        {errorFor('deliveryKinds') && (
          <p role="alert" className="text-sm text-red-600">
            {errorFor('deliveryKinds')}
          </p>
        )}
      </fieldset>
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

export default ProductForm;
