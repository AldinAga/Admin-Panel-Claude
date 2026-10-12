'use client';

import { useState } from 'react';
import type { Catalogue } from '@/lib/schemas';

/**
 * Controlled module checklist driven by a product's catalogue.
 *
 * - Core modules are always granted by the API, so they show as checked and disabled and are never part of
 *   the emitted value (the API adds them itself).
 * - A deprecated module cannot be newly granted (the API refuses it), so it is only listed when it is
 *   already in `previous` - the rights as they stand today - where it stays removable.
 * - Checking a module checks what it depends on, transitively; unchecking one that a checked module still
 *   needs is refused with a warning, because the API would reject the result anyway.
 */
export function ModulePicker({
  catalogue,
  value,
  onChange,
  previous,
}: {
  catalogue: Pick<Catalogue, 'modules'>;
  value: string[];
  onChange: (next: string[]) => void;
  previous?: string[];
}) {
  const [warning, setWarning] = useState<string | null>(null);
  const byKey = new Map(catalogue.modules.map((m) => [m.key, m]));
  const label = (key: string) => byKey.get(key)?.name ?? key;
  const grandfathered = new Set(previous ?? []);
  const checked = new Set([...value, ...catalogue.modules.filter((m) => m.core).map((m) => m.key)]);
  const offered = catalogue.modules.filter((m) => !m.deprecated || m.core || grandfathered.has(m.key));

  // Why each checked module is on: the checked modules that depend on it.
  const neededBy = (key: string) =>
    catalogue.modules.filter((m) => checked.has(m.key) && m.dependsOn.includes(key)).map((m) => m.name);

  function toggle(key: string, on: boolean) {
    // Defence in depth: the checkbox is disabled, but a core module must never be reported as a change.
    if (byKey.get(key)?.core) return;
    setWarning(null);
    if (on) {
      const next = new Set(value);
      // A retired module cannot be newly granted, so a module that needs one cannot be added either:
      // the API would answer module_dependency. Refuse here and say why instead of adding it silently.
      const blocked = new Set<string>();
      const visit = (k: string) => {
        const m = byKey.get(k);
        if (!m || m.core || next.has(k)) return;
        if (m.deprecated && !grandfathered.has(k)) {
          blocked.add(k);
          return;
        }
        next.add(k);
        m.dependsOn.forEach(visit);
      };
      visit(key);
      if (blocked.size > 0) {
        setWarning(
          `Modul „${label(key)}“ se ne može dodati: zavisi od povučenog modula ${[...blocked].map(label).join(', ')}.`
        );
        return;
      }
      onChange([...next].sort());
      return;
    }
    const dependents = neededBy(key);
    if (dependents.length > 0) {
      setWarning(`Modul „${label(key)}“ se ne može skinuti: potreban je za ${dependents.join(', ')}.`);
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
      <ul className="space-y-1">
        {offered.map((m) => {
          const reasons = checked.has(m.key) && !m.core ? neededBy(m.key) : [];
          return (
            <li key={m.key} className="text-sm">
              <label className="inline-flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={checked.has(m.key)}
                  disabled={m.core}
                  onChange={(e) => toggle(m.key, e.target.checked)}
                />
                <span>{m.name}</span>
              </label>
              {m.core && <span className="ml-2 text-xs text-gray-500">osnovni</span>}
              {m.deprecated && !m.core && <span className="ml-2 text-xs text-amber-700">povučen</span>}
              {reasons.length > 0 && <span className="ml-2 text-xs text-gray-500">potreban za {reasons.join(', ')}</span>}
              {m.description && <p className="ml-6 text-xs text-gray-500">{m.description}</p>}
            </li>
          );
        })}
      </ul>
    </fieldset>
  );
}

export default ModulePicker;
