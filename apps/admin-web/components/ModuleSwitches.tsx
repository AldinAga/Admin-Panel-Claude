'use client';

import { useState } from 'react';
import type { Catalogue } from '@/lib/schemas';

/**
 * One On/Off switch per module of a product, driven by its catalogue (SubscriptionForm; PlanForm keeps the
 * checklist in ModulePicker because a plan is a list of modules, not a set of per-client decisions).
 *
 * - A core module is always granted by the API: it shows On and locked, and is never part of the emitted value.
 * - A module with `remoteToggle=false` is granted through the plan only; the API refuses a per-subscription
 *   override (module_not_remote_toggle), so it is locked in whatever state it currently has.
 * - A deprecated module cannot be newly granted, so it is only offered when it is already in `previous` -
 *   the rights as they stand today - where it can still be switched off.
 * - Switching a module on switches on what it depends on, transitively, and says so; switching one off that a
 *   switched-on module still needs is refused with a message, because the API would reject the result anyway.
 */
export function ModuleSwitches({
  catalogue,
  value,
  onChange,
  previous,
  locked = false,
}: {
  catalogue: Pick<Catalogue, 'modules'>;
  /** Effective non-core modules that are On. */
  value: string[];
  onChange: (next: string[]) => void;
  previous?: string[];
  /** Whole control read-only (cancelled or unauthorised subscription). */
  locked?: boolean;
}) {
  const [warning, setWarning] = useState<string | null>(null);
  const byKey = new Map(catalogue.modules.map((m) => [m.key, m]));
  const label = (key: string) => byKey.get(key)?.name ?? key;
  const grandfathered = new Set(previous ?? []);
  const on = new Set([...value, ...catalogue.modules.filter((m) => m.core).map((m) => m.key)]);
  const offered = catalogue.modules.filter((m) => !m.deprecated || m.core || grandfathered.has(m.key));

  // Why a module is on: the switched-on modules that depend on it.
  const neededBy = (key: string) =>
    catalogue.modules.filter((m) => on.has(m.key) && m.dependsOn.includes(key)).map((m) => m.name);

  function toggle(key: string, turnOn: boolean) {
    const mod = byKey.get(key);
    // Defence in depth: the switch is disabled, but neither a core nor a plan-only module may be reported as a change.
    if (!mod || mod.core || !mod.remoteToggle) return;
    setWarning(null);
    if (turnOn) {
      const next = new Set(value);
      // A retired module cannot be newly granted and a plan-only one cannot be switched here, so a module that
      // needs one that is not already on cannot be added either: the API would refuse. Say why instead.
      const retired = new Set<string>();
      const planOnly = new Set<string>();
      const visit = (k: string) => {
        const m = byKey.get(k);
        if (!m || m.core || on.has(k) || next.has(k)) return;
        if (m.deprecated && !grandfathered.has(k)) {
          retired.add(k);
          return;
        }
        if (!m.remoteToggle) {
          planOnly.add(k);
          return;
        }
        next.add(k);
        m.dependsOn.forEach(visit);
      };
      visit(key);
      if (retired.size > 0) {
        setWarning(`Modul „${label(key)}“ se ne može uključiti: zavisi od povučenog modula ${[...retired].map(label).join(', ')}.`);
        return;
      }
      if (planOnly.size > 0) {
        setWarning(
          `Modul „${label(key)}“ se ne može uključiti: zavisi od modula ${[...planOnly].map(label).join(', ')} koji se menja samo kroz plan.`,
        );
        return;
      }
      onChange([...next].sort());
      return;
    }
    const dependents = neededBy(key);
    if (dependents.length > 0) {
      setWarning(`Modul „${label(key)}“ se ne može isključiti: potreban je za ${dependents.join(', ')}.`);
      return;
    }
    onChange(value.filter((k) => k !== key));
  }

  return (
    <fieldset className="space-y-2">
      <legend className="mb-1 text-sm font-medium">Moduli</legend>
      {warning && (
        <p role="alert" className="rounded-md border border-amber-300 bg-amber-50 p-2 text-sm text-amber-800 dark:bg-amber-900/30 dark:text-amber-200">
          {warning}
        </p>
      )}
      <ul className="divide-y divide-gray-200 rounded-md border border-gray-200 dark:divide-gray-700 dark:border-gray-700">
        {offered.map((m) => {
          const isOn = on.has(m.key);
          const planOnly = !m.core && !m.remoteToggle;
          const disabled = locked || m.core || planOnly;
          const reasons = isOn && !m.core ? neededBy(m.key) : [];
          const nameId = `module-switch-${m.key}-name`;
          const descId = `module-switch-${m.key}-desc`;
          return (
            <li key={m.key} className="flex items-start justify-between gap-4 p-3 text-sm">
              <div className="min-w-0">
                <span id={nameId} className="font-medium">
                  {m.name}
                </span>
                {m.core && <span className="ml-2 text-xs text-gray-500">jezgro</span>}
                {planOnly && <span className="ml-2 text-xs text-gray-500">menja se samo kroz plan</span>}
                {m.deprecated && !m.core && <span className="ml-2 text-xs text-amber-700">povučen</span>}
                {reasons.length > 0 && <span className="ml-2 text-xs text-gray-500">uključen jer ga traži {reasons.join(', ')}</span>}
                {m.description && (
                  <p id={descId} className="text-xs text-gray-500">
                    {m.description}
                  </p>
                )}
              </div>
              <div className="flex shrink-0 items-center gap-2">
                <span className="text-xs text-gray-600 dark:text-gray-300">{isOn ? 'Uključen' : 'Isključen'}</span>
                <button
                  type="button"
                  role="switch"
                  aria-checked={isOn}
                  aria-labelledby={nameId}
                  aria-describedby={m.description ? descId : undefined}
                  disabled={disabled}
                  onClick={() => toggle(m.key, !isOn)}
                  className={`relative inline-flex h-6 w-11 items-center rounded-full transition-colors disabled:opacity-60 ${
                    isOn ? 'bg-primary-600' : 'bg-gray-300 dark:bg-gray-600'
                  }`}
                >
                  <span
                    aria-hidden="true"
                    className={`inline-block h-5 w-5 rounded-full bg-white shadow transition-transform ${isOn ? 'translate-x-5' : 'translate-x-0.5'}`}
                  />
                </button>
              </div>
            </li>
          );
        })}
      </ul>
    </fieldset>
  );
}

export default ModuleSwitches;
