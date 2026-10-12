// Request-field parsing and catalogue loading shared by the plan and
// subscription services.
import { asc, eq } from 'drizzle-orm';
import { DomainError } from '../common/errors';
import { unprocessable } from '../common/validation';
import { Tx } from '../db/database.module';
import * as schema from '../db/schema';
import { EntitlementResult, isValidLimitValue, LimitTypeRow, LimitValue, ProductModuleRow } from './entitlements';

const MAX_LIST = 500;
const MAX_KEY = 100;

// Module keys: a list of non-empty strings, de-duplicated and sorted so the
// stored value and the audit snapshot do not depend on request order.
export function moduleListOf(label: string, v: unknown): string[] {
  if (
    !Array.isArray(v) ||
    v.length > MAX_LIST ||
    v.some((k) => typeof k !== 'string' || k.trim() === '' || k.length > MAX_KEY)
  ) {
    throw unprocessable(`Polje "${label}" mora biti lista ključeva modula.`);
  }
  return [...new Set(v as string[])].sort();
}

// Limit map: { key: integer >= 0 | null }. Own entries only, built with
// fromEntries, so a "__proto__" key cannot touch the prototype.
export function limitMapOf(label: string, v: unknown): Record<string, LimitValue> {
  if (typeof v !== 'object' || v === null || Array.isArray(v) || Object.keys(v).length > MAX_LIST) {
    throw unprocessable(`Polje "${label}" mora biti objekat sa ključevima limita.`);
  }
  const entries = Object.entries(v as Record<string, unknown>);
  for (const [key, value] of entries) {
    if (key === '' || key.length > MAX_KEY || !isValidLimitValue(value)) {
      throw unprocessable(
        `Limit "${key}" u polju "${label}" mora biti ceo broj veći ili jednak nuli, ili null za neograničeno.`,
        'invalid_limit',
      );
    }
  }
  return Object.fromEntries(entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) as Record<string, LimitValue>;
}

// Audit snapshots carry limits as [{key, value}] rather than as an object: the
// audit scrubber drops any object KEY containing "token" or "secret", which
// would silently erase a limit type such as "sms_tokens" from the trail.
export const limitPairs = (limits: Record<string, LimitValue>): Array<{ key: string; value: LimitValue }> =>
  Object.entries(limits)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, value]) => ({ key, value }));

const ISO = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,3})?(Z|[+-]\d{2}:\d{2})$/;

// ISO 8601 with an explicit offset (a bare local time would be ambiguous).
// A shape match is not enough - 2026-02-30 must not roll over to 1 March - so
// the calendar fields are checked against the parsed instant.
export function timestampOf(label: string, v: unknown): Date {
  const bad = () => unprocessable(`Polje "${label}" mora biti datum i vreme u ISO 8601 formatu sa vremenskom zonom.`);
  if (typeof v !== 'string') throw bad();
  const m = ISO.exec(v);
  if (!m) throw bad();
  const [y, mo, d, h, mi, s] = m.slice(1, 7).map(Number);
  const probe = new Date(Date.UTC(y, mo - 1, d, h, mi, s));
  const calendarOk =
    probe.getUTCFullYear() === y &&
    probe.getUTCMonth() === mo - 1 &&
    probe.getUTCDate() === d &&
    h < 24 &&
    mi < 60 &&
    s < 60;
  const date = new Date(v);
  if (!calendarOk || Number.isNaN(date.getTime())) throw bad();
  return date;
}

// remoteToggle is read here (not in ProductModuleRow) because only the subscription write path enforces it.
export interface Catalog {
  modules: Array<ProductModuleRow & { remoteToggle: boolean }>;
  limitTypes: LimitTypeRow[];
}

export async function loadCatalog(tx: Tx, productId: string): Promise<Catalog> {
  const modules = await tx
    .select({
      key: schema.productModule.key,
      dependsOn: schema.productModule.dependsOn,
      core: schema.productModule.core,
      deprecated: schema.productModule.deprecated,
      remoteToggle: schema.productModule.remoteToggle,
    })
    .from(schema.productModule)
    .where(eq(schema.productModule.productId, productId))
    .orderBy(asc(schema.productModule.key));
  const limitTypes = await tx
    .select({ key: schema.productLimitType.key, deprecated: schema.productLimitType.deprecated })
    .from(schema.productLimitType)
    .where(eq(schema.productLimitType.productId, productId))
    .orderBy(asc(schema.productLimitType.key));
  return { modules, limitTypes };
}

// The entitlement code is the machine-readable error; the detail is already
// Serbian and names the offending keys.
export function entitlementError(r: Extract<EntitlementResult, { ok: false }>, prefix?: string): DomainError {
  return unprocessable(prefix ? `${prefix} ${r.detail}` : r.detail, r.code);
}
