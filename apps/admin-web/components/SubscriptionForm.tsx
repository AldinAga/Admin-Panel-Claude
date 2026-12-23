'use client';

import { useRef, useState, type FormEvent } from 'react';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { FormField } from '@/components/FormField';
import { ModuleSwitches } from '@/components/ModuleSwitches';
import { RightsPreview, formatLimit, type PreviewRequest, type PreviewState } from '@/components/RightsPreview';
import { ApiError } from '@/lib/api';
import { formatDate } from '@/lib/format';
import { StatusReasonField, reasonIssue, reasonRequired } from '@/components/StatusReasonField';
import { statusLabel } from '@/lib/status-labels';
import type { SubscriptionInput } from '@/hooks/useSubscriptions';
import type { Catalogue, LimitValue, Plan, SubscriptionDetail } from '@/lib/schemas';
import { inputClass } from '@/components/ModalShell';

// Which field an API error code belongs to. Anything else (module_dependency, unknown_limit, ...) is shown
// as a form-level alert with the message exactly as received, so a new server-side code is not swallowed.
const ERROR_CODE_FIELD: Record<string, string> = {
  invalid_period: 'end',
  invalid_status: 'status',
  reason_required: 'reason',
  invalid_reason: 'reason',
  plan_not_found: 'plan',
  plan_inactive: 'plan',
  plan_product_mismatch: 'plan',
  extend_requires_active: 'end',
};

const INSTALLATIONS = 'installations';
const DEFAULT_INSTALLATIONS = 1;
const STATUSES = ['trial', 'active', 'past_due', 'suspended', 'cancelled'] as const;
const LIMIT_MESSAGE = 'Limit mora biti ceo broj ili prazno polje (važi limit plana).';
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

const dateOf = (iso: string) => iso.slice(0, 10);
const toIso = (date: string) => `${date}T00:00:00.000Z`;
const validDate = (date: string) => DATE_ONLY.test(date) && !Number.isNaN(Date.parse(toIso(date)));

/**
 * The operator's own calendar date. toISOString() is UTC, so in Belgrade between midnight and 01:00/02:00
 * it proposed yesterday as the start of a new subscription.
 */
function localDate(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** Start + one plan period, clamped to the end of the month (31 January + 1 month = 28/29 February). */
function addPeriod(date: string, period: string): string {
  if (!validDate(date)) return '';
  const [y, m, d] = date.split('-').map(Number);
  const months = period === 'year' ? 12 : 1;
  const target = new Date(Date.UTC(y, m - 1 + months, 1));
  const lastDay = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(d, lastDay));
  return target.toISOString().slice(0, 10);
}

/** Why a saved subscription needs extending, or null when it does not. */
export function lapsedBecause(s: Pick<SubscriptionDetail, 'status' | 'currentPeriodEnd'>, now: Date = new Date()): string | null {
  if (s.status === 'cancelled') return null;
  if (s.status === 'suspended') return 'Pretplata je suspendovana.';
  if (s.status === 'past_due') return 'Pretplata kasni sa plaćanjem.';
  if (Date.parse(s.currentPeriodEnd) <= now.getTime()) return `Period pretplate je istekao ${formatDate(s.currentPeriodEnd)}.`;
  return null;
}

/** Suspended / past due with the paid period still running: it is switched back on, never given another period. */
export function reactivateOnly(s: Pick<SubscriptionDetail, 'status' | 'currentPeriodEnd'>, now: Date = new Date()): boolean {
  return (s.status === 'suspended' || s.status === 'past_due') && Date.parse(s.currentPeriodEnd) > now.getTime();
}

interface LimitDraft {
  text: string;
  unlimited: boolean;
}

export function SubscriptionForm({
  catalogue,
  plans,
  clientId,
  subscription,
  readOnly = false,
  submitLabel,
  onSubmit,
  onCancel,
}: {
  catalogue: Catalogue;
  /** Every plan of the subscription's product; the form offers only the active ones (plus the one already in use). */
  plans: Plan[];
  clientId: string;
  /** Absent for a new subscription. */
  subscription?: SubscriptionDetail;
  readOnly?: boolean;
  submitLabel: string;
  /** Rejects with the ApiError of a refused request; the form binds it to a field or shows it. */
  onSubmit: (values: SubscriptionInput) => Promise<unknown>;
  onCancel?: () => void;
}) {
  const cancelled = subscription?.status === 'cancelled';
  const locked = readOnly || cancelled;

  const planById = new Map(plans.map((p) => [p.id, p]));
  const coreKeys = new Set(catalogue.modules.filter((m) => m.core).map((m) => m.key));
  // An inactive plan blocks moving ONTO it, not editing a subscription that already sits on it.
  const offeredPlans = plans.filter((p) => p.active || p.id === subscription?.planId);

  const today = localDate(new Date());
  const [loaded] = useState(subscription);
  const [planId, setPlanId] = useState(subscription?.planId ?? '');
  const [status, setStatus] = useState(subscription?.status ?? 'active');
  const [reason, setReason] = useState('');
  // Only a saved subscription whose status the operator is changing is asked why.
  // The server can know better than this (possibly stale) form: once it answers reason_required, ask regardless.
  const [serverWantsReason, setServerWantsReason] = useState(false);
  const askReason = !!subscription && (serverWantsReason || status !== subscription.status);
  const reasonNeeded = serverWantsReason || reasonRequired(status, subscription?.status);
  const [start, setStart] = useState(subscription ? dateOf(subscription.currentPeriodStart) : today);
  const [end, setEnd] = useState(subscription ? dateOf(subscription.currentPeriodEnd) : '');
  // Until the operator types an end date themselves, a new subscription's end follows the plan period.
  const endTouched = useRef(!!subscription);

  // The switches' value is the effective non-core module set; extra/removed are derived from it against the plan
  // at submit time, so a plan change can keep the operator's own additions and removals.
  const [modules, setModules] = useState<string[]>(() => subscription?.effective.modules.filter((k) => !coreKeys.has(k)) ?? []);

  const currentPlan = subscription ? planById.get(subscription.planId) : undefined;
  const overrides = subscription?.limitOverrides ?? {};
  // A retired limit type is only shown while it is still in use; the built-in installations limit is not a catalogue row.
  const limitTypes = [
    { key: INSTALLATIONS, name: 'Instalacije', unit: null as string | null },
    ...catalogue.limitTypes.filter((l) => !l.deprecated || l.key in overrides || (currentPlan && l.key in currentPlan.limits)),
  ];
  const [limitDrafts, setLimitDrafts] = useState<Record<string, LimitDraft>>(() =>
    Object.fromEntries(
      limitTypes.map((l) => {
        const has = l.key in overrides;
        const v = overrides[l.key];
        return [l.key, { text: has && v !== null ? String(v) : '', unlimited: has && v === null }];
      })
    )
  );
  // Overrides on a limit the form has no input for (a type the catalogue dropped) are carried through untouched.
  const shownKeys = new Set(limitTypes.map((l) => l.key));
  const carried = Object.entries(overrides).filter(([k]) => !shownKeys.has(k));

  const [preview, setPreview] = useState<PreviewState>({ kind: 'pending' });
  const [fieldError, setFieldError] = useState<{ field: string; message: string } | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [stale, setStale] = useState(false);
  const [confirmCancel, setConfirmCancel] = useState<SubscriptionInput | null>(null);
  // A ref, not state: a second click can arrive before React has rendered the disabled button.
  const inFlight = useRef(false);

  const errorFor = (field: string) => (fieldError?.field === field ? fieldError.message : null);
  const clear = (field: string) => {
    if (fieldError?.field === field) setFieldError(null);
  };

  const selectedPlan = planById.get(planId);
  const planModules = selectedPlan?.modules ?? [];
  const extraModules = modules.filter((k) => !planModules.includes(k) && !coreKeys.has(k)).sort();
  const removedModules = planModules.filter((k) => !modules.includes(k) && !coreKeys.has(k)).sort();

  /** The limit overrides the drafts describe, or the first draft that is not a whole number. */
  function overridesFromDrafts(): { value: Record<string, LimitValue> } | { badKey: string } {
    const value: Record<string, LimitValue> = Object.fromEntries(carried);
    for (const l of limitTypes) {
      const d = limitDrafts[l.key];
      if (!d) continue;
      const text = d.text.trim();
      if (d.unlimited) value[l.key] = null;
      else if (text === '')
        continue; // no override: the plan's value applies
      else if (/^\d+$/.test(text) && Number.isSafeInteger(Number(text))) value[l.key] = Number(text);
      else return { badKey: l.key };
    }
    return { value };
  }

  // The preview must describe exactly what Sačuvaj would send; a half-typed limit is simply not part of it yet.
  const draftOverrides = overridesFromDrafts();
  const request: PreviewRequest | null =
    locked || !selectedPlan || !('value' in draftOverrides)
      ? null
      : {
          ...(subscription ? { subscriptionId: subscription.id } : { clientId }),
          planId,
          extraModules,
          removedModules,
          limitOverrides: draftOverrides.value,
          status,
        };

  function changePlan(nextId: string) {
    const next = planById.get(nextId);
    // Keep the operator's own additions and removals on top of the new plan's modules.
    const kept = new Set([...(next?.modules ?? []), ...extraModules].filter((k) => !coreKeys.has(k) && !removedModules.includes(k)));
    setModules([...kept].sort());
    setPlanId(nextId);
    clear('plan');
    if (!endTouched.current && next) setEnd(addPeriod(start, next.period));
  }

  function changeStart(next: string) {
    setStart(next);
    clear('start');
    const p = planById.get(planId);
    if (!endTouched.current && p) setEnd(addPeriod(next, p.period));
  }

  async function perform(values: SubscriptionInput) {
    if (inFlight.current) return;
    inFlight.current = true;
    setPending(true);
    try {
      await onSubmit(values);
    } catch (err) {
      const code = err instanceof ApiError ? err.code : undefined;
      const message = err instanceof Error ? err.message : 'Došlo je do greške.';
      const field = code ? ERROR_CODE_FIELD[code] : undefined;
      if (code === 'reason_required') setServerWantsReason(true);
      if (code === 'period_changed' || code === 'status_changed') {
        // The form stays as typed; saving again would only be refused again, so it waits for the reload.
        setStale(true);
        setFormError(null);
      } else if (field) setFieldError({ field, message });
      else setFormError(message);
    } finally {
      inFlight.current = false;
      setPending(false);
    }
  }

  function submit(e: FormEvent) {
    e.preventDefault();
    if (locked || inFlight.current) return;
    // Defence in depth: the button is disabled, but Enter in a field submits the form too.
    if (preview.kind !== 'ok') return;
    setFormError(null);
    setFieldError(null);

    if (!selectedPlan) return setFieldError({ field: 'plan', message: 'Izaberite plan.' });
    if (!validDate(start)) return setFieldError({ field: 'start', message: 'Unesite ispravan datum početka.' });
    if (!validDate(end)) return setFieldError({ field: 'end', message: 'Unesite ispravan datum kraja.' });
    if (toIso(end) <= toIso(start)) {
      return setFieldError({ field: 'end', message: 'Kraj perioda mora biti posle početka perioda.' });
    }
    if (!('value' in draftOverrides)) {
      return setFieldError({ field: `limit:${draftOverrides.badKey}`, message: LIMIT_MESSAGE });
    }

    if (askReason) {
      const issue = reasonIssue(reason) ?? (reasonNeeded && !reason.trim() ? 'Unesite razlog.' : null);
      if (issue) return setFieldError({ field: 'reason', message: issue });
    }

    const values: SubscriptionInput = {
      planId,
      extraModules,
      removedModules,
      limitOverrides: draftOverrides.value,
      status,
      // An untouched date goes back as the stored timestamp: the date input cannot show its time of day.
      currentPeriodStart:
        subscription && start === dateOf(subscription.currentPeriodStart) ? subscription.currentPeriodStart : toIso(start),
      currentPeriodEnd: subscription && end === dateOf(subscription.currentPeriodEnd) ? subscription.currentPeriodEnd : toIso(end),
      // What was loaded: the server refuses (409 period_changed) when a newer end or plan has been saved since.
      // Frozen at mount like the editable state above: a newer refetched prop must not make a stale save look fresh.
      ...(loaded && { expectedPeriodEnd: loaded.currentPeriodEnd, expectedPlanId: loaded.planId, expectedStatus: loaded.status }),
    };
    if (askReason && reason.trim()) values.reason = reason.trim();
    // Cancelling is terminal (the API refuses every later change), so it is confirmed first.
    if (status === 'cancelled' && subscription?.status !== 'cancelled') {
      setConfirmCancel(values);
      return;
    }
    void perform(values);
  }

  const statusOptions = STATUSES.filter((s) => s !== 'cancelled' || subscription);
  const canSave = !locked && !pending && !stale && preview.kind === 'ok';

  // A saved subscription that has run out (period over, or the sweep / an operator moved it to past_due or
  // suspended) must say so and offer the way back: "Produži" fills the form, Sačuvaj makes it real.
  const lapsedReason = !subscription || locked ? null : lapsedBecause(subscription);
  const vratiOnly = !!subscription && !locked && reactivateOnly(subscription);
  // Early extension of a subscription in good standing: exactly one plan period from the SAVED end, nothing else
  // in the form is sent, so unsaved edits are neither saved nor lost.
  const quickEnd =
    subscription && currentPlan && !locked && subscription.status === 'active' && !lapsedBecause(subscription)
      ? `${addPeriod(dateOf(subscription.currentPeriodEnd), currentPlan.period)}${subscription.currentPeriodEnd.slice(10)}`
      : null;
  const [confirmExtend, setConfirmExtend] = useState(false);
  // The page re-mounts the form on the re-read detail after every save, which would drop unsaved edits while the
  // page says "sačuvana"; so the quick extension waits until the form matches what is saved.
  const snapshot = JSON.stringify({ planId, status, start, end, modules: [...modules].sort(), limitDrafts });
  const savedSnapshot = useRef<string | null>(null);
  savedSnapshot.current ??= snapshot;
  const dirty = snapshot !== savedSnapshot.current;
  function restore() {
    setStatus('active');
    clear('status');
  }
  function extend() {
    const period = planById.get(planId)?.period ?? 'month';
    // From today, or from the end date in the form when that is still ahead (an early extension).
    const from = validDate(end) && end > today ? end : today;
    if (status === 'past_due' || status === 'suspended') setStatus('active');
    endTouched.current = true;
    setEnd(addPeriod(from, period));
    clear('end');
  }

  return (
    <form onSubmit={submit} noValidate className="space-y-4">
      {cancelled && <p className="notice">Otkazana pretplata je samo za čitanje.</p>}
      {lapsedReason && (
        <div role="note" aria-label="Pretplata je istekla" className="notice notice-warn space-y-2">
          <p className="notice-title">{lapsedReason}</p>
          {vratiOnly ? (
            <>
              <p>
                Plaćeni period traje do {formatDate(subscription!.currentPeriodEnd)}. Vrati samo uključuje pretplatu ponovo, kraj
                perioda se ne menja; zatim kliknite Sačuvaj.
              </p>
              <button type="button" onClick={restore} disabled={status === 'active'} className="btn-glass-primary btn-sm">
                Vrati
              </button>
            </>
          ) : (
            <>
              <p>
                Kad licenca instalacije istekne i prođe odlaganje, program radi prema režimu isteka proizvoda (zaključavanje ili
                siguran režim). Kliknite Produži, proverite pregled prava i sačuvajte; nova licenca se izdaje ubrzo posle čuvanja i
                stiže na instalaciju pri sledećem osvežavanju.
              </p>
              <button type="button" onClick={extend} className="btn-glass-primary btn-sm">
                Produži
              </button>
            </>
          )}
        </div>
      )}
      {quickEnd && (
        <div className="flex items-center justify-end gap-3">
          {dirty && (
            <span id="quick-extend-hint" className="text-sm text-soft">
              Prvo sačuvajte izmene.
            </span>
          )}
          <button
            type="button"
            onClick={() => setConfirmExtend(true)}
            disabled={pending || dirty || stale}
            aria-describedby={dirty ? 'quick-extend-hint' : undefined}
            className="btn-glass btn-sm"
          >
            Produži za period
          </button>
        </div>
      )}
      {stale && (
        <div role="alert" className="notice notice-danger space-y-2">
          <p>Pretplata je u međuvremenu izmenjena. Učitajte stranicu ponovo.</p>
          <button type="button" onClick={() => window.location.reload()} className="btn-glass-primary btn-sm">
            Učitaj ponovo
          </button>
        </div>
      )}
      {formError && (
        <p role="alert" className="notice notice-danger">
          {formError}
        </p>
      )}
      {/* A disabled fieldset disables every control inside it, including the module switches. */}
      <fieldset disabled={locked} className="space-y-4">
        <div className="grid gap-4 sm:grid-cols-2">
          <FormField label="Plan" error={errorFor('plan')}>
            {(p) => (
              <select {...p} value={planId} onChange={(e) => changePlan(e.target.value)} className={inputClass}>
                {!subscription && <option value="">Izaberite plan</option>}
                {offeredPlans.map((pl) => (
                  <option key={pl.id} value={pl.id}>
                    {pl.name}
                  </option>
                ))}
              </select>
            )}
          </FormField>
          <FormField label="Status" error={errorFor('status')}>
            {(p) => (
              <select
                {...p}
                value={status}
                onChange={(e) => {
                  setStatus(e.target.value);
                  clear('status');
                }}
                className={inputClass}
              >
                {statusOptions.map((s) => (
                  <option key={s} value={s}>
                    {statusLabel(s)}
                  </option>
                ))}
              </select>
            )}
          </FormField>
          <FormField label="Početak perioda" error={errorFor('start')}>
            {(p) => <input {...p} type="date" value={start} onChange={(e) => changeStart(e.target.value)} className={inputClass} />}
          </FormField>
          <FormField label="Kraj perioda" error={errorFor('end')}>
            {(p) => (
              <input
                {...p}
                type="date"
                value={end}
                onChange={(e) => {
                  endTouched.current = true;
                  setEnd(e.target.value);
                  clear('end');
                }}
                className={inputClass}
              />
            )}
          </FormField>
        </div>

        {askReason && <StatusReasonField value={reason} onChange={(v) => { setReason(v); clear('reason'); }} required={reasonNeeded} error={errorFor('reason')} />}

        <ModuleSwitches
          catalogue={catalogue}
          value={modules}
          onChange={setModules}
          previous={subscription?.effective.modules}
          locked={locked}
        />

        <fieldset className="space-y-2">
          <legend className="mb-1 text-sm font-medium">Limiti</legend>
          <div className="grid gap-4 sm:grid-cols-2">
            {limitTypes.map((l) => {
              const draft = limitDrafts[l.key] ?? { text: '', unlimited: false };
              const planValue = selectedPlan
                ? l.key in selectedPlan.limits
                  ? selectedPlan.limits[l.key]
                  : l.key === INSTALLATIONS
                    ? DEFAULT_INSTALLATIONS
                    : undefined
                : undefined;
              const label = l.unit ? `${l.name} (${l.unit})` : l.name;
              const set = (next: LimitDraft) => {
                setLimitDrafts((d) => ({ ...d, [l.key]: next }));
                clear(`limit:${l.key}`);
              };
              return (
                <div key={l.key} className="space-y-1">
                  <FormField
                    label={label}
                    error={
                      errorFor(`limit:${l.key}`) ?? (!('value' in draftOverrides) && draftOverrides.badKey === l.key ? LIMIT_MESSAGE : null)
                    }
                    hint={selectedPlan ? `Prazno = važi limit plana (${formatLimit(planValue)})` : 'Prazno = važi limit plana'}
                  >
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
      </fieldset>

      {!locked && <RightsPreview request={request} catalogue={catalogue} onStateChange={setPreview} />}

      {!locked && (
        <div className="flex justify-end gap-2">
          {onCancel && (
            <button type="button" onClick={onCancel} disabled={pending} className="btn-glass">
              Otkaži
            </button>
          )}
          <button type="submit" disabled={!canSave} className="btn-glass-primary">
            {submitLabel}
          </button>
        </div>
      )}

      <ConfirmDialog
        open={confirmExtend && quickEnd !== null && !!subscription}
        title="Produženje pretplate"
        message={
          <>
            Kraj perioda se pomera za jedan period plana, status ostaje isti.
            <br />
            Sada: <strong>{subscription ? formatDate(subscription.currentPeriodEnd) : ''}</strong>
            <br />
            Posle: <strong>{quickEnd ? formatDate(quickEnd) : ''}</strong>
          </>
        }
        confirmLabel="Potvrdi produženje"
        onCancel={() => setConfirmExtend(false)}
        onConfirm={async () => {
          setConfirmExtend(false);
          if (quickEnd && subscription && !dirty) {
            await perform({ currentPeriodEnd: quickEnd, expectedPeriodEnd: subscription.currentPeriodEnd, expectedPlanId: subscription.planId });
          }
        }}
      />
      <ConfirmDialog
        open={confirmCancel !== null}
        title="Otkazivanje pretplate"
        message="Otkazana pretplata se više ne može menjati. Da li ste sigurni?"
        confirmLabel="Otkaži pretplatu"
        onCancel={() => setConfirmCancel(null)}
        onConfirm={async () => {
          const values = confirmCancel;
          setConfirmCancel(null);
          if (values) await perform(values);
        }}
      />
    </form>
  );
}

export default SubscriptionForm;
