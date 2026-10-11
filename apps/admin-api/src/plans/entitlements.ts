// Effective rights of a subscription: which modules and limits a customer gets.
// Pure on purpose - services load the catalogue rows and call this, so every
// rule below is testable without a database and no caller can skip a rule by
// reaching for a different code path.

export type LimitValue = number | null; // null = unlimited

// Structural subset of the product_module row; the Drizzle row is assignable.
export interface ProductModuleRow {
  key: string;
  dependsOn: string[];
  core: boolean;
  deprecated: boolean;
}

// Structural subset of the product_limit_type row.
export interface LimitTypeRow {
  key: string;
  deprecated: boolean;
}

// Built into every product (it is not a product_limit_type row): how many
// installations a subscription may have. Defaults to one so a subscription
// that never mentions it cannot silently mean "unlimited".
export const INSTALLATIONS_LIMIT = 'installations';
export const DEFAULT_INSTALLATIONS = 1;

export interface EntitlementInput {
  modules: ProductModuleRow[];
  // Not part of the original signature: the limit-key check needs the product's
  // limit types, and only the caller can load them.
  limitTypes: LimitTypeRow[];
  plan: { modules: string[]; limits: Record<string, LimitValue> };
  extraModules: string[];
  removedModules: string[];
  limitOverrides: Record<string, LimitValue>;
  // What the stored plan/subscription already grants before this change. A
  // deprecated module or limit stays valid when it is already there; only
  // ADDING one is refused. Omit for a brand-new plan or subscription.
  previous?: { modules: string[]; limitKeys: string[] };
}

export type EntitlementErrorCode =
  | 'module_dependency'
  | 'unknown_module'
  | 'core_module_removed'
  | 'unknown_limit'
  | 'invalid_limit';

export type EntitlementResult =
  | { ok: true; modules: string[]; limits: Record<string, LimitValue> }
  | { ok: false; code: EntitlementErrorCode; detail: string };

const fail = (code: EntitlementErrorCode, detail: string): EntitlementResult => ({ ok: false, code, detail });
const quote = (keys: string[]) => keys.map((k) => `"${k}"`).join(', ');

export function isValidLimitValue(v: unknown): v is LimitValue {
  return v === null || (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0);
}

// The plan's limits overwritten key by key by the overrides, plus the built-in
// installations default. Shared so a preview of an UNCHANGED grant reports the
// same limits the rules above would have produced. Entries/fromEntries rather
// than property assignment, so a key named "__proto__" never reaches the prototype.
export function mergeLimits(
  planLimits: Record<string, LimitValue>,
  overrides: Record<string, LimitValue>,
): Record<string, LimitValue> {
  const merged = new Map<string, LimitValue>([[INSTALLATIONS_LIMIT, DEFAULT_INSTALLATIONS]]);
  for (const [key, value] of [...Object.entries(planLimits), ...Object.entries(overrides)]) merged.set(key, value);
  return Object.fromEntries([...merged.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

export function computeEntitlements(input: EntitlementInput): EntitlementResult {
  const known = new Map(input.modules.map((m) => [m.key, m]));
  const grandfatheredModules = new Set(input.previous?.modules ?? []);
  const grandfatheredLimits = new Set(input.previous?.limitKeys ?? []);

  // A key that is not in the catalogue is refused wherever it appears,
  // including in removedModules: removing a typo would look like it worked.
  const unknownModules = [...new Set([...input.plan.modules, ...input.extraModules, ...input.removedModules])]
    .filter((k) => !known.has(k))
    .sort();
  if (unknownModules.length > 0) {
    return fail('unknown_module', `Nepoznat modul: ${quote(unknownModules)}.`);
  }

  const coreKeys = input.modules.filter((m) => m.core).map((m) => m.key);
  const removedCore = input.removedModules.filter((k) => known.get(k)!.core);
  if (removedCore.length > 0) {
    return fail('core_module_removed', `Osnovni modul se ne može ukloniti: ${quote([...new Set(removedCore)].sort())}.`);
  }

  const removed = new Set(input.removedModules);
  const included = new Set([...input.plan.modules, ...input.extraModules, ...coreKeys].filter((k) => !removed.has(k)));

  // Only additions are checked, and only for modules that end up granted: a
  // plan that already carries a module the manifest has since retired must stay
  // editable, a subscription may always remove one, and one it removed cannot be
  // quietly brought back (previous.modules is the stored EFFECTIVE set, so a
  // removed module is not in it). Core modules are always granted, never "added".
  const addedDeprecated = [...included]
    .filter((k) => {
      const m = known.get(k)!;
      return m.deprecated && !m.core && !grandfatheredModules.has(k);
    })
    .sort();
  if (addedDeprecated.length > 0) {
    return fail('unknown_module', `Modul je povučen i ne može se dodati: ${quote(addedDeprecated)}.`);
  }

  const missing: string[] = [];
  for (const key of [...included].sort()) {
    for (const dep of known.get(key)!.dependsOn) {
      if (!included.has(dep)) missing.push(`Modul "${key}" zahteva modul "${dep}".`);
    }
  }
  if (missing.length > 0) return fail('module_dependency', missing.join(' '));

  // Limits: the plan's, overwritten key by key by the subscription's overrides.
  // Entries/fromEntries rather than property assignment, so a key named
  // "__proto__" can never reach the prototype.
  const limitTypes = new Map(input.limitTypes.map((l) => [l.key, l]));
  const requested = [...Object.entries(input.plan.limits), ...Object.entries(input.limitOverrides)];
  for (const [key, value] of requested) {
    if (!isValidLimitValue(value)) {
      return fail('invalid_limit', `Limit "${key}" mora biti ceo broj veći ili jednak nuli, ili prazna vrednost za neograničeno.`);
    }
    if (key === INSTALLATIONS_LIMIT) continue;
    const type = limitTypes.get(key);
    if (!type) return fail('unknown_limit', `Nepoznat tip limita: "${key}".`);
    if (type.deprecated && !grandfatheredLimits.has(key)) {
      return fail('unknown_limit', `Tip limita je povučen i ne može se dodati: "${key}".`);
    }
  }

  return {
    ok: true,
    modules: [...included].sort(),
    limits: mergeLimits(input.plan.limits, input.limitOverrides),
  };
}

// What a stored plan/subscription pair grants today: (plan U extra U core) minus
// removed. Used as `previous.modules`, so "already present" means "actually
// granted", not merely "listed somewhere".
export function storedEffectiveModules(
  catalog: ProductModuleRow[],
  planModules: string[],
  extraModules: string[],
  removedModules: string[],
): string[] {
  const removed = new Set(removedModules);
  const core = catalog.filter((m) => m.core).map((m) => m.key);
  return [...new Set([...planModules, ...extraModules, ...core])].filter((k) => !removed.has(k)).sort();
}
