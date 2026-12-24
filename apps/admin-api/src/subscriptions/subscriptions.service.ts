import { Inject, Injectable } from '@nestjs/common';
import { and, desc, eq, ne, sql } from 'drizzle-orm';
import { AuditService } from '../audit/audit.service';
import { clientArchived, DomainError, productArchived } from '../common/errors';
import { afterCursor, parseCursor, parseLimit, toPage } from '../common/pagination';
import {
  asRecord,
  isUniqueViolationOn,
  reasonOf,
  rejectUnknownFields,
  rethrowConstraintViolation,
  unprocessable,
  UUID,
} from '../common/validation';
import { DB, Db, Tx, withTransaction } from '../db/database.module';
import * as schema from '../db/schema';
import { enqueueOutbox, recordSubscriptionChange } from '../licenses/outbox';
import { Actor } from '../operators/operators.service';
import { computeEntitlements, LimitValue, ProductModuleRow, storedEffectiveModules } from '../plans/entitlements';
import { Catalog, entitlementError, limitMapOf, limitPairs, loadCatalog, moduleListOf, timestampOf } from '../plans/plan-input';

export const STATUSES = ['trial', 'active', 'past_due', 'suspended', 'cancelled'] as const;
type Status = (typeof STATUSES)[number];

export interface SubscriptionView {
  id: string;
  createdAt: string;
  clientId: string;
  productId: string;
  planId: string;
  extraModules: string[];
  removedModules: string[];
  limitOverrides: Record<string, LimitValue>;
  status: Status;
  currentPeriodStart: string;
  currentPeriodEnd: string;
  cancelAt: string | null;
  // 0 to 100. Data only while billing is off: no invoice reads it yet (docs/admin-api.md, "Subscription discount").
  discountPercent: number;
  discountUntil: string | null;
}

type Row = typeof schema.subscription.$inferSelect;
// Everything an operator may set, in the stored shape.
interface Fields {
  planId: string;
  extraModules: string[];
  removedModules: string[];
  limitOverrides: Record<string, LimitValue>;
  status: Status;
  currentPeriodStart: Date;
  currentPeriodEnd: Date;
  discountPercent: number;
  discountUntil: Date | null;
}

const FIELDS = [
  'planId',
  'extraModules',
  'removedModules',
  'limitOverrides',
  'status',
  'currentPeriodStart',
  'currentPeriodEnd',
  'discountPercent',
  'discountUntil',
] as const;

const fieldsOf = (r: Row): Fields => ({
  planId: r.planId,
  extraModules: [...r.extraModules].sort(),
  removedModules: [...r.removedModules].sort(),
  limitOverrides: limitMapOf('limitOverrides', r.limitOverrides),
  status: r.status as Status,
  currentPeriodStart: r.currentPeriodStart,
  currentPeriodEnd: r.currentPeriodEnd,
  // numeric(5,2) comes back as text ("12.50").
  discountPercent: Number(r.discountPercent),
  discountUntil: r.discountUntil,
});

// Audit snapshot: explicit allow-list, ISO timestamps, limit overrides as pairs
// (the scrubber would drop an object key such as "sms_tokens").
const auditFrom = (clientId: string, productId: string, f: Fields) => ({
  clientId,
  productId,
  ...f,
  limitOverrides: limitPairs(f.limitOverrides),
  currentPeriodStart: f.currentPeriodStart.toISOString(),
  currentPeriodEnd: f.currentPeriodEnd.toISOString(),
  discountUntil: f.discountUntil ? f.discountUntil.toISOString() : null,
});

// The stored form of the discount columns (numeric takes text).
const storedDiscount = (f: Pick<Fields, 'discountPercent'>) => ({ discountPercent: f.discountPercent.toFixed(2) });

// A percentage from 0 to 100 with at most two decimals. Strings are refused: "10" is not a number a client meant.
export function discountPercentOf(v: unknown): number {
  // toFixed(2) round-trips exactly for a value with at most two decimals, so 12.345 and 1e-12 are refused.
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 100 || Number(v.toFixed(2)) !== v) {
    throw unprocessable('Polje "discountPercent" mora biti broj od 0 do 100 sa najviše dve decimale.', 'invalid_discount');
  }
  return v;
}

// null clears the end date (the discount then has no end).
export const discountUntilOf = (v: unknown): Date | null => (v === null ? null : timestampOf('discountUntil', v));

// Longest single extension; a longer one is a deliberate PATCH of currentPeriodEnd.
export const MAX_EXTEND_DAYS = 366;
const auditView = (r: Row) => auditFrom(r.clientId, r.productId, fieldsOf(r));

const view = (r: Row): SubscriptionView => ({
  id: r.id,
  createdAt: r.createdAt.toISOString(),
  clientId: r.clientId,
  productId: r.productId,
  ...fieldsOf(r),
  currentPeriodStart: r.currentPeriodStart.toISOString(),
  currentPeriodEnd: r.currentPeriodEnd.toISOString(),
  cancelAt: r.cancelAt ? r.cancelAt.toISOString() : null,
  discountUntil: r.discountUntil ? r.discountUntil.toISOString() : null,
});

export function statusOf(v: unknown): Status {
  if (typeof v !== 'string' || !(STATUSES as readonly string[]).includes(v)) {
    throw unprocessable(`Status mora biti jedna od vrednosti: ${STATUSES.join(', ')}.`, 'invalid_status');
  }
  return v as Status;
}

export function planIdOf(v: unknown): string {
  if (typeof v !== 'string' || !UUID.test(v)) throw unprocessable('Polje "planId" mora biti ispravan identifikator plana.');
  return v;
}

const invalidPeriod = () => unprocessable('Kraj perioda mora biti posle početka perioda.', 'invalid_period');

type PlanRow = typeof schema.plan.$inferSelect;
export type Rights = { modules: string[]; limits: Record<string, LimitValue> };

// A refusal carries exactly what DomainError needs, so the real write path
// throws it and the preview reports it - one source for code, text and status.
export interface Refusal {
  ok: false;
  code: string;
  detail: string;
  status: number;
}
const refuse = (code: string, detail: string, status = 422): Refusal => ({ ok: false, code, detail, status });
const refusalOf = (e: DomainError): Refusal => refuse(e.code, e.message, e.status);
export const throwRefusal = (r: Refusal): never => {
  throw new DomainError(r.code, r.detail, r.status);
};

export type SubscriptionChange =
  | {
      kind: 'create';
      clientId: string;
      values: Pick<Fields, 'planId' | 'extraModules' | 'removedModules' | 'limitOverrides' | 'status'>;
    }
  // `current` must already be the (locked, for a write) stored row.
  | { kind: 'patch'; current: Row; changes: Partial<Fields> };

export type SubscriptionEvaluation =
  | Refusal
  | { ok: true; kind: 'create'; plan: PlanRow; rights: Rights }
  | { ok: true; kind: 'patch'; noop: true }
  // `rights` is null for a status/period-only change: nothing about the grant is
  // recomputed, so a drifted catalogue cannot block a cancel or suspend.
  | { ok: true; kind: 'patch'; noop: false; after: Fields; plan: PlanRow; oldPlan: PlanRow; rights: Rights | null };

// A plan that still carries a retired module is grandfathered for the
// subscriptions already on it, but cannot be given to a new one. Say so by name
// rather than with the generic "cannot add" text.
function retiredPlanRefusal(catalog: ProductModuleRow[], planModules: string[], removed: string[]): Refusal | null {
  const retired = catalog
    .filter((m) => m.deprecated && !m.core && planModules.includes(m.key) && !removed.includes(m.key))
    .map((m) => m.key)
    .sort();
  if (retired.length === 0) return null;
  return refuse(
    'unknown_module',
    `Plan sadrži povučen modul (${retired.map((k) => `"${k}"`).join(', ')}) i ne može se dodeliti novoj pretplati.`,
  );
}

// Some modules are granted through the plan only (the product's manifest says remote_toggle: false), so an
// operator cannot switch them per subscription. Only an override that is NEW in this change counts: an unchanged
// one must not block an unrelated edit, and an override the plan already satisfies (extra of a module the plan
// grants, removal of one it does not) changes nothing and is ignored.
function remoteToggleRefusal(
  catalog: Catalog['modules'],
  planModules: string[],
  extra: string[],
  removed: string[],
): Refusal | null {
  const locked = new Set(catalog.filter((m) => !m.remoteToggle && !m.core).map((m) => m.key));
  const offending = [
    ...extra.filter((k) => !planModules.includes(k)),
    ...removed.filter((k) => planModules.includes(k)),
  ]
    .filter((k) => locked.has(k))
    .sort();
  if (offending.length === 0) return null;
  return refuse(
    'module_not_remote_toggle',
    `Modul se menja samo kroz plan, ne po pretplati: ${offending.map((k) => `"${k}"`).join(', ')}.`,
  );
}

const clientNotFound = () => new DomainError('client_not_found', 'Klijent nije pronađen.', 404);
const subscriptionExists = () =>
  new DomainError('subscription_exists', 'Klijent već ima aktivnu pretplatu za ovaj proizvod.', 409);

// Every accept/refuse decision about creating or changing a subscription lives
// here, and ONLY here: create() and patch() throw its refusal, and the rights
// preview reports it. Keeping one function is what guarantees the preview says
// "refused, code X" exactly when saving would. `lock` takes the SHARE lock on
// the plan that serialises with a concurrent plan edit; a preview passes false
// because it writes and waits for nothing.
export async function evaluateSubscriptionChange(
  tx: Tx,
  change: SubscriptionChange,
  opts: { lock: boolean },
): Promise<SubscriptionEvaluation> {
  const loadPlan = async (id: string): Promise<PlanRow | undefined> => {
    const q = tx.select().from(schema.plan).where(eq(schema.plan.id, id));
    const [plan] = await (opts.lock ? q.for('share') : q);
    return plan;
  };

  if (change.kind === 'create') {
    const { clientId, values } = change;
    if (values.status === 'cancelled') return refuse('invalid_status', 'Pretplata se ne može napraviti kao otkazana.');
    if (!UUID.test(clientId)) return refusalOf(clientNotFound());
    const [client] = await tx.select({ status: schema.client.status }).from(schema.client).where(eq(schema.client.id, clientId));
    if (!client) return refusalOf(clientNotFound());
    if (client.status !== 'active') return refusalOf(clientArchived());
    const plan = await loadPlan(values.planId);
    if (!plan) return refuse('plan_not_found', 'Plan nije pronađen.');
    if (!plan.active) return refuse('plan_inactive', 'Plan nije aktivan i ne može se dodeliti.');
    // A plain read: the product is only archived by an explicit operator
    // action, and locking it here would invert the product-edit lock order.
    const [product] = await tx.select({ status: schema.product.status }).from(schema.product).where(eq(schema.product.id, plan.productId));
    if (!product) throw new Error('Integrity error: plan without product');
    if (product.status !== 'active') return refusalOf(productArchived());

    const catalog = await loadCatalog(tx, plan.productId);
    const retired = retiredPlanRefusal(catalog.modules, plan.modules, values.removedModules);
    if (retired) return retired;
    const rights = computeEntitlements({
      ...catalog,
      plan: { modules: plan.modules, limits: limitMapOf('limits', plan.limits) },
      extraModules: values.extraModules,
      removedModules: values.removedModules,
      limitOverrides: values.limitOverrides,
    });
    if (!rights.ok) return refusalOf(entitlementError(rights));
    const notToggleable = remoteToggleRefusal(catalog.modules, plan.modules, values.extraModules, values.removedModules);
    if (notToggleable) return notToggleable;
    // The unique index stays the claim for races; this read only lets the
    // preview (and an obvious duplicate) refuse with the same code up front.
    const [live] = await tx
      .select({ id: schema.subscription.id })
      .from(schema.subscription)
      .where(
        and(
          eq(schema.subscription.clientId, clientId),
          eq(schema.subscription.productId, plan.productId),
          ne(schema.subscription.status, 'cancelled'),
        ),
      );
    if (live) return refusalOf(subscriptionExists());

    return { ok: true, kind: 'create', plan, rights: { modules: rights.modules, limits: rights.limits } };
  }

  const { current, changes } = change;
  // Terminal: the caller checks this on the locked row, so two racing PATCHes
  // cannot both pass it (the second sees 'cancelled' once the first commits).
  if (current.status === 'cancelled') {
    return refuse('subscription_cancelled', 'Otkazana pretplata se ne može menjati.', 409);
  }
  // A suspended / past-due subscription whose paid period is still running is brought back with a status change
  // only. Moving its end later at the same time would hand out a free period on top of the remaining time, so
  // the extension is a separate, deliberate step on an active subscription (lapsed ones may be extended here).
  if (
    (current.status === 'suspended' || current.status === 'past_due') &&
    current.currentPeriodEnd.getTime() > Date.now() &&
    changes.currentPeriodEnd !== undefined &&
    changes.currentPeriodEnd > current.currentPeriodEnd
  ) {
    return refuse(
      'extend_requires_active',
      'Pretplata nije aktivna, a period još traje. Prvo je vratite (status „Aktivna“, bez izmene kraja perioda), pa tek onda produžite.',
      409,
    );
  }
  const before = fieldsOf(current);
  const after: Fields = { ...before, ...changes };
  if (after.currentPeriodEnd <= after.currentPeriodStart) return refusalOf(invalidPeriod());
  if (JSON.stringify(auditView(current)) === JSON.stringify(auditFrom(current.clientId, current.productId, after))) {
    return { ok: true, kind: 'patch', noop: true };
  }

  const [oldPlan] = await tx.select().from(schema.plan).where(eq(schema.plan.id, current.planId));
  // SHARE even when the plan is unchanged: it serialises with a plan edit.
  const plan = await loadPlan(after.planId);
  if (!plan) return refuse('plan_not_found', 'Plan nije pronađen.');
  if (plan.productId !== current.productId) {
    return refuse('plan_product_mismatch', 'Plan pripada drugom proizvodu od pretplate.');
  }
  // An inactive plan blocks moving ONTO it, not editing a subscription
  // that already sits on it.
  if (after.planId !== current.planId && !plan.active) {
    return refuse('plan_inactive', 'Plan nije aktivan i ne može se dodeliti.');
  }

  // Only a change to what the subscription is ENTITLED to is checked. A
  // status-only change (cancel, suspend, mark past due) must still go
  // through when a later manifest has changed the catalogue under a live
  // subscription so that its stored grant no longer computes.
  const rightsChanged =
    after.planId !== before.planId ||
    JSON.stringify(after.extraModules) !== JSON.stringify(before.extraModules) ||
    JSON.stringify(after.removedModules) !== JSON.stringify(before.removedModules) ||
    JSON.stringify(after.limitOverrides) !== JSON.stringify(before.limitOverrides);
  if (!rightsChanged) return { ok: true, kind: 'patch', noop: false, after, plan, oldPlan, rights: null };

  const catalog = await loadCatalog(tx, current.productId);
  const oldLimits = limitMapOf('limits', oldPlan.limits);
  if (after.planId !== current.planId) {
    const retired = retiredPlanRefusal(catalog.modules, plan.modules, after.removedModules);
    if (retired) return retired;
  }
  const rights = computeEntitlements({
    ...catalog,
    plan: { modules: plan.modules, limits: limitMapOf('limits', plan.limits) },
    extraModules: after.extraModules,
    removedModules: after.removedModules,
    limitOverrides: after.limitOverrides,
    previous: {
      // What is actually granted today - a module this subscription
      // removed is not "already present" and cannot be quietly re-added.
      modules: storedEffectiveModules(catalog.modules, oldPlan.modules, before.extraModules, before.removedModules),
      limitKeys: [...Object.keys(oldLimits), ...Object.keys(before.limitOverrides)],
    },
  });
  if (!rights.ok) return refusalOf(entitlementError(rights));
  const notToggleable = remoteToggleRefusal(
    catalog.modules,
    plan.modules,
    after.extraModules.filter((k) => !before.extraModules.includes(k)),
    after.removedModules.filter((k) => !before.removedModules.includes(k)),
  );
  if (notToggleable) return notToggleable;
  return {
    ok: true,
    kind: 'patch',
    noop: false,
    after,
    plan,
    oldPlan,
    rights: { modules: rights.modules, limits: rights.limits },
  };
}

@Injectable()
export class SubscriptionsService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly audit: AuditService,
  ) {}

  async create(clientId: string, body: unknown, actor: Actor): Promise<SubscriptionView> {
    const b = asRecord(body);
    rejectUnknownFields(b, FIELDS);
    const values = {
      planId: planIdOf(b.planId),
      extraModules: b.extraModules === undefined ? [] : moduleListOf('extraModules', b.extraModules),
      removedModules: b.removedModules === undefined ? [] : moduleListOf('removedModules', b.removedModules),
      limitOverrides: b.limitOverrides === undefined ? {} : limitMapOf('limitOverrides', b.limitOverrides),
      status: statusOf(b.status),
      currentPeriodStart: timestampOf('currentPeriodStart', b.currentPeriodStart),
      currentPeriodEnd: timestampOf('currentPeriodEnd', b.currentPeriodEnd),
      discountPercent: b.discountPercent === undefined ? 0 : discountPercentOf(b.discountPercent),
      discountUntil: b.discountUntil === undefined ? null : discountUntilOf(b.discountUntil),
    };
    if (values.currentPeriodEnd <= values.currentPeriodStart) throw invalidPeriod();
    try {
      return await withTransaction(this.db, async (tx) => {
        const decision = await evaluateSubscriptionChange(tx, { kind: 'create', clientId, values }, { lock: true });
        if (!decision.ok) return throwRefusal(decision);
        if (decision.kind !== 'create') throw new Error('unreachable');
        const plan = decision.plan;

        // The partial unique index is the claim on "one live subscription per
        // client and product"; a duplicate surfaces as 23505 below.
        const [row] = await tx
          .insert(schema.subscription)
          .values({ clientId, productId: plan.productId, ...values, ...storedDiscount(values) })
          .returning();
        await this.audit.record(tx, {
          actorType: 'operator',
          actorId: actor.id,
          action: 'subscription.create',
          entityType: 'subscription',
          entityId: row.id,
          before: null,
          after: auditView(row),
          ip: actor.ip,
        });
        await recordSubscriptionChange(tx, { productId: row.productId, clientId, subscriptionId: row.id, kind: 'created' });
        await enqueueOutbox(tx, 'subscription.changed', { subscriptionId: row.id });
        return view(row);
      });
    } catch (err) {
      if (isUniqueViolationOn(err, 'subscription_one_live_per_client_product')) {
        throw subscriptionExists();
      }
      return rethrowConstraintViolation(err);
    }
  }

  async list(clientId: string, query: Record<string, unknown>): Promise<{ items: SubscriptionView[]; nextCursor: string | null }> {
    const limit = parseLimit(query.limit);
    const cursor = parseCursor(query.cursor);
    const status = query.status === undefined ? undefined : statusOf(query.status);
    if (!UUID.test(clientId)) throw this.clientNotFound();
    await this.requireClient(this.db, clientId);
    const rows = await this.db
      .select({ row: schema.subscription, ts: sql<string>`${schema.subscription.createdAt}::text` })
      .from(schema.subscription)
      .where(
        and(
          eq(schema.subscription.clientId, clientId),
          status ? eq(schema.subscription.status, status) : undefined,
          afterCursor(schema.subscription.createdAt, schema.subscription.id, cursor),
        ),
      )
      .orderBy(desc(schema.subscription.createdAt), desc(schema.subscription.id))
      .limit(limit + 1);
    return toPage(
      rows.map((r) => ({ item: view(r.row), ts: r.ts, id: r.row.id })),
      limit,
    );
  }

  async get(clientId: string, id: string): Promise<SubscriptionView> {
    if (!UUID.test(clientId) || !UUID.test(id)) throw this.notFound();
    const [row] = await this.db
      .select()
      .from(schema.subscription)
      .where(and(eq(schema.subscription.id, id), eq(schema.subscription.clientId, clientId)));
    if (!row) throw this.notFound();
    return view(row);
  }

  // The global detail route knows only the subscription id; the owning client
  // is part of the answer instead of a precondition.
  async getById(id: string): Promise<{ view: SubscriptionView; row: Row }> {
    if (!UUID.test(id)) throw this.notFound();
    const [row] = await this.db.select().from(schema.subscription).where(eq(schema.subscription.id, id));
    if (!row) throw this.notFound();
    return { view: view(row), row };
  }

  async patch(clientId: string, id: string, body: unknown, actor: Actor): Promise<SubscriptionView> {
    const b = asRecord(body);
    rejectUnknownFields(b, [...FIELDS, 'reason', 'expectedPeriodEnd', 'expectedPlanId', 'expectedStatus']);
    // Audit only: never part of the stored row, the outbox payload or the signed licence (it can hold personal data).
    const reason = reasonOf(b.reason);
    const expectedStatus = b.expectedStatus === undefined ? undefined : statusOf(b.expectedStatus);
    // Optimistic concurrency for a period extension: the end and the plan the operator saw. Not stored fields.
    const expectedEnd = b.expectedPeriodEnd === undefined ? undefined : timestampOf('expectedPeriodEnd', b.expectedPeriodEnd);
    if (b.expectedPlanId !== undefined && (typeof b.expectedPlanId !== 'string' || !UUID.test(b.expectedPlanId))) {
      throw unprocessable('Polje "expectedPlanId" mora biti ispravan identifikator plana.');
    }
    const expectedPlan = b.expectedPlanId === undefined ? undefined : (b.expectedPlanId as string).toLowerCase();
    const changes: Partial<Fields> = {};
    if (b.planId !== undefined) changes.planId = planIdOf(b.planId);
    if (b.extraModules !== undefined) changes.extraModules = moduleListOf('extraModules', b.extraModules);
    if (b.removedModules !== undefined) changes.removedModules = moduleListOf('removedModules', b.removedModules);
    if (b.limitOverrides !== undefined) changes.limitOverrides = limitMapOf('limitOverrides', b.limitOverrides);
    if (b.status !== undefined) changes.status = statusOf(b.status);
    if (b.currentPeriodStart !== undefined) changes.currentPeriodStart = timestampOf('currentPeriodStart', b.currentPeriodStart);
    if (b.currentPeriodEnd !== undefined) changes.currentPeriodEnd = timestampOf('currentPeriodEnd', b.currentPeriodEnd);
    if (b.discountPercent !== undefined) changes.discountPercent = discountPercentOf(b.discountPercent);
    if (b.discountUntil !== undefined) changes.discountUntil = discountUntilOf(b.discountUntil);
    if (Object.keys(changes).length === 0) throw unprocessable('Navedite bar jedno polje za izmenu.');
    if (!UUID.test(clientId) || !UUID.test(id)) throw this.notFound();

    try {
      return await withTransaction(this.db, async (tx) => {
        // NO KEY UPDATE matches what the UPDATE below takes anyway, and does not
        // block the KEY SHARE a concurrent plan edit takes via the change feed.
        const [current] = await tx
          .select()
          .from(schema.subscription)
          .where(and(eq(schema.subscription.id, id), eq(schema.subscription.clientId, clientId)))
          .for('no key update');
        if (!current) throw this.notFound();
        if (
          (expectedEnd !== undefined && expectedEnd.getTime() !== current.currentPeriodEnd.getTime()) ||
          (expectedPlan !== undefined && expectedPlan !== current.planId.toLowerCase())
        ) {
          throw new DomainError('period_changed', 'Kraj perioda je u međuvremenu izmenjen. Osvežite stranicu i pokušajte ponovo.', 409);
        }
        if (expectedStatus !== undefined && expectedStatus !== current.status) {
          throw new DomainError('status_changed', 'Status pretplate je u međuvremenu izmenjen. Osvežite stranicu i pokušajte ponovo.', 409);
        }
        const decision = await evaluateSubscriptionChange(tx, { kind: 'patch', current, changes }, { lock: true });
        if (!decision.ok) return throwRefusal(decision);
        if (decision.kind !== 'patch') throw new Error('unreachable');
        if (decision.noop) return view(current);
        const after = decision.after;
        // A stale writer must not put an old end or plan back: a PATCH that really moves one of them has to say what it saw.
        if (after.currentPeriodEnd.getTime() !== current.currentPeriodEnd.getTime() && expectedEnd === undefined) {
          throw new DomainError('precondition_required', 'Uz izmenu kraja perioda navedite "expectedPeriodEnd" (kraj perioda koji ste videli).', 422);
        }
        if (after.planId.toLowerCase() !== current.planId.toLowerCase() && expectedPlan === undefined) {
          throw new DomainError('precondition_required', 'Uz izmenu plana navedite "expectedPlanId" (plan koji ste videli).', 422);
        }
        if (after.status !== current.status && expectedStatus === undefined) {
          throw new DomainError('precondition_required', 'Uz izmenu statusa navedite "expectedStatus" (status koji ste videli).', 422);
        }
        // Taking a subscription away is explained; bringing it back (or any other change) may be.
        if ((after.status === 'suspended' || after.status === 'cancelled') && after.status !== current.status && reason === null) {
          throw new DomainError('reason_required', 'Razlog je obavezan za suspenziju i otkazivanje pretplate.', 422);
        }

        const cancelling = after.status === 'cancelled';
        const [row] = await tx
          .update(schema.subscription)
          .set({ ...after, ...storedDiscount(after) })
          .where(and(eq(schema.subscription.id, id), eq(schema.subscription.clientId, clientId)))
          .returning();
        await this.audit.record(tx, {
          actorType: 'operator',
          actorId: actor.id,
          action: cancelling ? 'subscription.cancel' : 'subscription.update',
          entityType: 'subscription',
          entityId: id,
          before: auditView(current),
          after: reason === null ? auditView(row) : { ...auditView(row), reason },
          ip: actor.ip,
        });
        await recordSubscriptionChange(tx, {
          productId: row.productId,
          clientId,
          subscriptionId: id,
          kind: cancelling ? 'cancelled' : 'updated',
        });
        // Only a patch of the status alone is a change GET/heartbeat catch by themselves.
        const statusOnly = Object.keys(changes).length === 1 && changes.status !== undefined;
        await enqueueOutbox(tx, 'subscription.changed', statusOnly ? { subscriptionId: id, change: 'status' } : { subscriptionId: id });
        return view(row);
      });
    } catch (err) {
      return rethrowConstraintViolation(err);
    }
  }

  // "Add N days to the period I am looking at." Not a second code path: it turns the request into the PATCH of
  // currentPeriodEnd that an operator would make and runs patch(), so the stale-end check (period_changed),
  // extend_requires_active, the cancelled refusal, the audit row and the outbox event are exactly the PATCH's.
  // The new end is counted from `expectedPeriodEnd` (what the caller saw), never from "now" or a fresh read.
  async extend(id: string, body: unknown, actor: Actor): Promise<SubscriptionView> {
    const b = asRecord(body);
    rejectUnknownFields(b, ['days', 'expectedPeriodEnd', 'reason']);
    const days = b.days;
    if (typeof days !== 'number' || !Number.isInteger(days) || days < 1 || days > MAX_EXTEND_DAYS) {
      throw unprocessable(`Polje "days" mora biti ceo broj od 1 do ${MAX_EXTEND_DAYS}.`, 'invalid_days');
    }
    if (b.expectedPeriodEnd === undefined) {
      throw new DomainError('precondition_required', 'Navedite "expectedPeriodEnd" (kraj perioda koji ste videli).', 422);
    }
    const expectedEnd = timestampOf('expectedPeriodEnd', b.expectedPeriodEnd);
    if (!UUID.test(id)) throw this.notFound();
    const [found] = await this.db
      .select({ clientId: schema.subscription.clientId })
      .from(schema.subscription)
      .where(eq(schema.subscription.id, id));
    if (!found) throw this.notFound();
    const newEnd = new Date(expectedEnd.getTime() + days * 24 * 60 * 60 * 1000);
    // An extension that still ends in the past would "succeed" and change nothing the customer can use.
    if (newEnd.getTime() <= Date.now()) {
      throw new DomainError('extend_period_in_past', 'Produženi period bi i dalje završio u prošlosti. Povećajte "days".', 422);
    }
    return this.patch(
      found.clientId,
      id,
      { currentPeriodEnd: newEnd.toISOString(), expectedPeriodEnd: expectedEnd.toISOString(), reason: b.reason },
      actor,
    );
  }

  private async requireClient(db: Pick<Db, 'select'>, clientId: string): Promise<{ status: string }> {
    const [c] = await db
      .select({ id: schema.client.id, status: schema.client.status })
      .from(schema.client)
      .where(eq(schema.client.id, clientId));
    if (!c) throw this.clientNotFound();
    return c;
  }

  private notFound(): DomainError {
    return new DomainError('subscription_not_found', 'Pretplata nije pronađena.', 404);
  }

  private clientNotFound(): DomainError {
    return clientNotFound();
  }
}
