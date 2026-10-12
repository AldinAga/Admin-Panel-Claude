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
const DEFAULT_INSTALLATIONS = 1;
const LIMIT_REQUIRED = 'Unesite broj ili označite Neograničeno.';
const LIMIT_NOT_WHOLE = 'Limit mora biti ceo broj.';
const inputClass =
  'w-full rounded-md border border-gray-300 px-3 py-2 text-sm disabled:opacity-60 dark:border-gray-600 dark:bg-gray-800';

interface LimitDraft {
  text: string;
  unlimited: boolean;
}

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
  // The built-in installations limit is not a catalogue row; it comes first.
  const limitTypes = [
    { key: INSTALLATIONS, name: 'Instalacije', unit: null as string | null, deprecated: false },
    ...catalogue.limitTypes.filter((l) => !l.deprecated || (initial && l.key in initial.limits)),
  ];
  // Same explicit model as SubscriptionForm: "unlimited" is a checkbox that sends null, never an empty field.
  // An empty field used to mean unlimited here and "inherit the plan" there, so the same gesture meant
  // opposite things on two screens. Now an empty number with the box off is simply refused.
  // A stored null prefills as checked; an absent installations limit is the API default 1; an absent
  // catalogue limit starts empty so the operator has to choose rather than inherit a silent unlimited.
  const [limitDrafts, setLimitDrafts] = useState<Record<string, LimitDraft>>(() =>
    Object.fromEntries(
      limitTypes.map((l) => {
        const has = initial ? l.key in initial.limits : false;
        const stored = initial?.limits[l.key];
        if (l.key === INSTALLATIONS && !has) return [l.key, { text: String(DEFAULT_INSTALLATIONS), unlimited: false }];
        return [l.key, { text: has && stored !== null ? String(stored) : '', unlimited: has && stored === null }];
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

    const limits: Record<string, LimitValue> = Object.fromEntries(carried);
    for (const l of limitTypes) {
      const draft = limitDrafts[l.key] ?? { text: '', unlimited: false };
      const text = draft.text.trim();
      if (draft.unlimited) limits[l.key] = null;
      else if (text === '') return setFieldError({ field: `limit:${l.key}`, message: LIMIT_REQUIRED });
      else if (/^\d+$/.test(text) && Number.isSafeInteger(Number(text))) limits[l.key] = Number(text);
      else return setFieldError({ field: `limit:${l.key}`, message: LIMIT_NOT_WHOLE });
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
            {limitTypes.map((l) => {
              const draft = limitDrafts[l.key] ?? { text: '', unlimited: false };
              const set = (next: LimitDraft) => {
                setLimitDrafts((d) => ({ ...d, [l.key]: next }));
                clear(`limit:${l.key}`);
              };
              return (
                <div key={l.key} className="space-y-1">
                  <FormField label={l.unit ? `${l.name} (${l.unit})` : l.name} error={errorFor(`limit:${l.key}`)}>
                    {(p) => (
                      <input
                        {...p}
                        value={draft.text}
                        disabled={draft.unlimited}
                        onChange={(e) => set({ text: e.target.value, unlimited: false })}
                        inputMode="numeric"
                        className={inputClass}
                      />
                    )}
                  </FormField>
                  <label className="inline-flex items-center gap-2 text-xs">
                    <input
                      type="checkbox"
                      aria-label={`Neograničeno (${l.name})`}
                      checked={draft.unlimited}
                      onChange={(e) => set({ text: '', unlimited: e.target.checked })}
                    />
                    Neograničeno
                  </label>
                </div>
              );
            })}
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
