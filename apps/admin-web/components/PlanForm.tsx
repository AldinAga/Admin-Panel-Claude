'use client';

import { useRef, useState, type FormEvent } from 'react';
import { FormField } from '@/components/FormField';
import { ModulePicker } from '@/components/ModulePicker';
import { ApiError } from '@/lib/api';
import { toMinor } from '@/lib/money';
import type { PlanInput } from '@/hooks/useProducts';
import type { Catalogue, LimitValue, Plan } from '@/lib/schemas';

// Which field an API error code belongs to. Anything else (module_dependency, unknown_limit, ...) is shown
// as a form-level alert with the message exactly as received, so a new server-side code is not swallowed.
const ERROR_CODE_FIELD: Record<string, string> = {
  invalid_price: 'price',
};

const INSTALLATIONS = 'installations';
const inputClass = 'w-full rounded-md border border-gray-300 px-3 py-2 text-sm dark:border-gray-600 dark:bg-gray-800';

/** 123456 -> "1234,56": the plain form the price input accepts back through toMinor (no thousands dots). */
function minorToInput(minor: number): string {
  return `${Math.floor(minor / 100)},${String(minor % 100).padStart(2, '0')}`;
}

export function PlanForm({
  catalogue,
  initial,
  submitLabel,
  onSubmit,
  onCancel,
}: {
  catalogue: Catalogue;
  initial?: Plan;
  submitLabel: string;
  /** Rejects with the ApiError of a refused request; the form binds it to a field or shows it. */
  onSubmit: (values: PlanInput) => Promise<unknown>;
  onCancel?: () => void;
}) {
  const [name, setName] = useState(initial?.name ?? '');
  const [modules, setModules] = useState<string[]>(initial?.modules ?? []);
  const [price, setPrice] = useState(initial ? minorToInput(initial.priceMinor) : '');
  const [currency, setCurrency] = useState(initial?.currency ?? 'RSD');
  const [period, setPeriod] = useState(initial?.period ?? 'month');
  const [trialDays, setTrialDays] = useState(String(initial?.trialDays ?? 0));
  const [active, setActive] = useState(initial?.active ?? true);

  // A retired limit type is only shown while the plan still carries it; it cannot be newly added.
  // The built-in installations limit is not a catalogue row; it comes first. Absent means 1 (API default), null unlimited.
  const limitTypes = [
    { key: INSTALLATIONS, name: 'Instalacije', unit: null as string | null, deprecated: false },
    ...catalogue.limitTypes.filter((l) => !l.deprecated || (initial && l.key in initial.limits)),
  ];
  const [limitText, setLimitText] = useState<Record<string, string>>(() =>
    Object.fromEntries(
      limitTypes.map((l) => {
        const stored = initial?.limits[l.key];
        if (l.key === INSTALLATIONS && stored === undefined) return [l.key, '1'];
        return [l.key, stored == null ? '' : String(stored)];
      })
    )
  );
  // Limits the form has no input for (a type the catalogue dropped) are
  // carried through untouched: PATCH replaces the whole map, so omitting them would silently delete them.
  const shownKeys = new Set(limitTypes.map((l) => l.key));
  const carried = Object.entries(initial?.limits ?? {}).filter(([k]) => !shownKeys.has(k));

  const [fieldError, setFieldError] = useState<{ field: string; message: string } | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  // A ref, not state: a second click can arrive before React has rendered the disabled button.
  const inFlight = useRef(false);

  const errorFor = (field: string) => (fieldError?.field === field ? fieldError.message : null);
  const clear = (field: string) => {
    if (fieldError?.field === field) setFieldError(null);
  };

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (inFlight.current) return;
    setFormError(null);
    setFieldError(null);

    const trimmedName = name.trim();
    if (!trimmedName) return setFieldError({ field: 'name', message: 'Naziv je obavezan.' });

    let priceMinor: number;
    try {
      priceMinor = toMinor(price);
    } catch (err) {
      return setFieldError({ field: 'price', message: err instanceof Error ? err.message : 'Neispravan iznos.' });
    }

    const trial = trialDays.trim();
    if (!/^\d+$/.test(trial) || Number(trial) > 365) {
      return setFieldError({ field: 'trial', message: 'Probni dani moraju biti ceo broj od 0 do 365.' });
    }

    // Empty means "bez ograničenja" and is sent as an explicit null; a typed value must be a whole number.
    const limits: Record<string, LimitValue> = Object.fromEntries(carried);
    for (const l of limitTypes) {
      const text = (limitText[l.key] ?? '').trim();
      if (text === '') limits[l.key] = null;
      else if (/^\d+$/.test(text) && Number.isSafeInteger(Number(text))) limits[l.key] = Number(text);
      else {
        return setFieldError({ field: `limit:${l.key}`, message: 'Limit mora biti ceo broj ili prazno polje za bez ograničenja.' });
      }
    }

    inFlight.current = true;
    setPending(true);
    try {
      await onSubmit({ name: trimmedName, modules, limits, priceMinor, currency, period, trialDays: Number(trial), active });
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
        <FormField label="Cena" error={errorFor('price')} hint="Npr. 1.200,00">
          {(p) => (
            <input
              {...p}
              value={price}
              onChange={(e) => {
                setPrice(e.target.value);
                clear('price');
              }}
              inputMode="decimal"
              className={inputClass}
            />
          )}
        </FormField>
        <FormField label="Valuta">
          {(p) => (
            <select {...p} value={currency} onChange={(e) => setCurrency(e.target.value)} className={inputClass}>
              <option value="RSD">RSD</option>
              <option value="EUR">EUR</option>
            </select>
          )}
        </FormField>
        <FormField label="Period">
          {(p) => (
            <select {...p} value={period} onChange={(e) => setPeriod(e.target.value)} className={inputClass}>
              <option value="month">Mesečno</option>
              <option value="year">Godišnje</option>
            </select>
          )}
        </FormField>
        <FormField label="Probni dani" error={errorFor('trial')}>
          {(p) => (
            <input
              {...p}
              value={trialDays}
              onChange={(e) => {
                setTrialDays(e.target.value);
                clear('trial');
              }}
              inputMode="numeric"
              className={inputClass}
            />
          )}
        </FormField>
        <label className="flex items-center gap-2 self-end pb-2 text-sm">
          <input type="checkbox" checked={active} onChange={(e) => setActive(e.target.checked)} />
          Aktivan
        </label>
      </div>

      <ModulePicker catalogue={catalogue} value={modules} onChange={setModules} previous={initial?.modules} />

      {limitTypes.length > 0 && (
        <fieldset className="space-y-2">
          <legend className="mb-1 text-sm font-medium">Limiti</legend>
          <div className="grid gap-4 sm:grid-cols-2">
            {limitTypes.map((l) => (
              <FormField
                key={l.key}
                label={l.unit ? `${l.name} (${l.unit})` : l.name}
                error={errorFor(`limit:${l.key}`)}
                hint={l.key === INSTALLATIONS ? 'Prazno = neograničeno' : 'Prazno = bez ograničenja'}
              >
                {(p) => (
                  <input
                    {...p}
                    value={limitText[l.key] ?? ''}
                    onChange={(e) => {
                      setLimitText((t) => ({ ...t, [l.key]: e.target.value }));
                      clear(`limit:${l.key}`);
                    }}
                    inputMode="numeric"
                    className={inputClass}
                  />
                )}
              </FormField>
            ))}
          </div>
        </fieldset>
      )}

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

export default PlanForm;
