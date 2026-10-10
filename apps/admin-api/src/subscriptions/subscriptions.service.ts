import { Inject, Injectable } from '@nestjs/common';
import { and, desc, eq, sql } from 'drizzle-orm';
import { AuditService } from '../audit/audit.service';
import { clientArchived, DomainError, productArchived } from '../common/errors';
import { afterCursor, parseCursor, parseLimit, toPage } from '../common/pagination';
import {
  asRecord,
  isUniqueViolationOn,
  rejectUnknownFields,
  rethrowConstraintViolation,
  unprocessable,
  UUID,
} from '../common/validation';
import { DB, Db, withTransaction } from '../db/database.module';
import * as schema from '../db/schema';
import { enqueueOutbox, recordSubscriptionChange } from '../licenses/outbox';
import { Actor } from '../operators/operators.service';
import { computeEntitlements, LimitValue, ProductModuleRow, storedEffectiveModules } from '../plans/entitlements';
import { entitlementError, limitMapOf, limitPairs, loadCatalog, moduleListOf, timestampOf } from '../plans/plan-input';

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
}

const FIELDS = [
  'planId',
  'extraModules',
  'removedModules',
  'limitOverrides',
  'status',
  'currentPeriodStart',
  'currentPeriodEnd',
] as const;

const fieldsOf = (r: Row): Fields => ({
  planId: r.planId,
  extraModules: [...r.extraModules].sort(),
  removedModules: [...r.removedModules].sort(),
  limitOverrides: limitMapOf('limitOverrides', r.limitOverrides),
  status: r.status as Status,
  currentPeriodStart: r.currentPeriodStart,
  currentPeriodEnd: r.currentPeriodEnd,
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
});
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
});

function statusOf(v: unknown): Status {
  if (typeof v !== 'string' || !(STATUSES as readonly string[]).includes(v)) {
    throw unprocessable(`Status mora biti jedna od vrednosti: ${STATUSES.join(', ')}.`, 'invalid_status');
  }
  return v as Status;
}

function planIdOf(v: unknown): string {
  if (typeof v !== 'string' || !UUID.test(v)) throw unprocessable('Polje "planId" mora biti ispravan identifikator plana.');
  return v;
}

const invalidPeriod = () => unprocessable('Kraj perioda mora biti posle početka perioda.', 'invalid_period');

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
    };
    if (values.status === 'cancelled') {
      throw unprocessable('Pretplata se ne može napraviti kao otkazana.', 'invalid_status');
    }
    if (values.currentPeriodEnd <= values.currentPeriodStart) throw invalidPeriod();
    if (!UUID.test(clientId)) throw this.clientNotFound();

    try {
      return await withTransaction(this.db, async (tx) => {
        const client = await this.requireClient(tx, clientId);
        if (client.status !== 'active') throw clientArchived();
        // SHARE: a concurrent plan edit (which re-validates live subscriptions)
        // waits for this insert instead of missing it.
        const [plan] = await tx.select().from(schema.plan).where(eq(schema.plan.id, values.planId)).for('share');
        if (!plan) throw unprocessable('Plan nije pronađen.', 'plan_not_found');
        if (!plan.active) throw unprocessable('Plan nije aktivan i ne može se dodeliti.', 'plan_inactive');
        // A plain read: the product is only archived by an explicit operator
        // action, and locking it here would invert the product-edit lock order.
        const [product] = await tx.select({ status: schema.product.status }).from(schema.product).where(eq(schema.product.id, plan.productId));
        if (!product) throw new Error('Integrity error: plan without product');
        if (product.status !== 'active') throw productArchived();

        const catalog = await loadCatalog(tx, plan.productId);
        this.refuseRetiredPlan(catalog.modules, plan.modules, values.removedModules);
        const rights = computeEntitlements({
          ...catalog,
          plan: { modules: plan.modules, limits: limitMapOf('limits', plan.limits) },
          extraModules: values.extraModules,
          removedModules: values.removedModules,
          limitOverrides: values.limitOverrides,
        });
        if (!rights.ok) throw entitlementError(rights);

        // The partial unique index is the claim on "one live subscription per
        // client and product"; a duplicate surfaces as 23505 below.
        const [row] = await tx
          .insert(schema.subscription)
          .values({ clientId, productId: plan.productId, ...values })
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
        throw new DomainError('subscription_exists', 'Klijent već ima aktivnu pretplatu za ovaj proizvod.', 409);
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

  async patch(clientId: string, id: string, body: unknown, actor: Actor): Promise<SubscriptionView> {
    const b = asRecord(body);
    rejectUnknownFields(b, FIELDS);
    const changes: Partial<Fields> = {};
    if (b.planId !== undefined) changes.planId = planIdOf(b.planId);
    if (b.extraModules !== undefined) changes.extraModules = moduleListOf('extraModules', b.extraModules);
    if (b.removedModules !== undefined) changes.removedModules = moduleListOf('removedModules', b.removedModules);
    if (b.limitOverrides !== undefined) changes.limitOverrides = limitMapOf('limitOverrides', b.limitOverrides);
    if (b.status !== undefined) changes.status = statusOf(b.status);
    if (b.currentPeriodStart !== undefined) changes.currentPeriodStart = timestampOf('currentPeriodStart', b.currentPeriodStart);
    if (b.currentPeriodEnd !== undefined) changes.currentPeriodEnd = timestampOf('currentPeriodEnd', b.currentPeriodEnd);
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
        // Terminal: checked on the locked row, so two racing PATCHes cannot
        // both pass it (the second sees 'cancelled' once the first commits).
        if (current.status === 'cancelled') {
          throw new DomainError('subscription_cancelled', 'Otkazana pretplata se ne može menjati.', 409);
        }

        const before = fieldsOf(current);
        const after: Fields = { ...before, ...changes };
        if (after.currentPeriodEnd <= after.currentPeriodStart) throw invalidPeriod();
        if (JSON.stringify(auditView(current)) === JSON.stringify(auditFrom(current.clientId, current.productId, after))) return view(current);

        const [oldPlan] = await tx.select().from(schema.plan).where(eq(schema.plan.id, current.planId));
        // SHARE even when the plan is unchanged: it serialises with a plan edit.
        const [plan] = await tx.select().from(schema.plan).where(eq(schema.plan.id, after.planId)).for('share');
        if (!plan) throw unprocessable('Plan nije pronađen.', 'plan_not_found');
        if (plan.productId !== current.productId) {
          throw unprocessable('Plan pripada drugom proizvodu od pretplate.', 'plan_product_mismatch');
        }
        // An inactive plan blocks moving ONTO it, not editing a subscription
        // that already sits on it.
        if (after.planId !== current.planId && !plan.active) {
          throw unprocessable('Plan nije aktivan i ne može se dodeliti.', 'plan_inactive');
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
        if (rightsChanged) {
          const catalog = await loadCatalog(tx, current.productId);
          const oldLimits = limitMapOf('limits', oldPlan.limits);
          const planModules = plan.modules;
          if (after.planId !== current.planId) this.refuseRetiredPlan(catalog.modules, planModules, after.removedModules);
          const rights = computeEntitlements({
            ...catalog,
            plan: { modules: planModules, limits: limitMapOf('limits', plan.limits) },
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
          if (!rights.ok) throw entitlementError(rights);
        }

        const cancelling = after.status === 'cancelled';
        const [row] = await tx
          .update(schema.subscription)
          .set(after)
          .where(and(eq(schema.subscription.id, id), eq(schema.subscription.clientId, clientId)))
          .returning();
        await this.audit.record(tx, {
          actorType: 'operator',
          actorId: actor.id,
          action: cancelling ? 'subscription.cancel' : 'subscription.update',
          entityType: 'subscription',
          entityId: id,
          before: auditView(current),
          after: auditView(row),
          ip: actor.ip,
        });
        await recordSubscriptionChange(tx, {
          productId: row.productId,
          clientId,
          subscriptionId: id,
          kind: cancelling ? 'cancelled' : 'updated',
        });
        await enqueueOutbox(tx, 'subscription.changed', { subscriptionId: id });
        return view(row);
      });
    } catch (err) {
      return rethrowConstraintViolation(err);
    }
  }

  // A plan that still carries a retired module is grandfathered for the
  // subscriptions already on it, but cannot be given to a new one. Say so by name
  // rather than with the generic "cannot add" text.
  private refuseRetiredPlan(catalog: ProductModuleRow[], planModules: string[], removed: string[]): void {
    const retired = catalog
      .filter((m) => m.deprecated && !m.core && planModules.includes(m.key) && !removed.includes(m.key))
      .map((m) => m.key)
      .sort();
    if (retired.length > 0) {
      throw unprocessable(
        `Plan sadrži povučen modul (${retired.map((k) => `"${k}"`).join(', ')}) i ne može se dodeliti novoj pretplati.`,
        'unknown_module',
      );
    }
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
    return new DomainError('client_not_found', 'Klijent nije pronađen.', 404);
  }
}
