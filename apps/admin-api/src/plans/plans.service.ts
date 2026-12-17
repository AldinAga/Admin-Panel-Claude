import { Inject, Injectable } from '@nestjs/common';
import { and, desc, eq, ne, sql } from 'drizzle-orm';
import { AuditService } from '../audit/audit.service';
import { DomainError, productArchived } from '../common/errors';
import { afterCursor, parseCursor, parseLimit, toPage } from '../common/pagination';
import {
  asRecord,
  rejectUnknownFields,
  requiredText,
  rethrowConstraintViolation,
  unprocessable,
  UUID,
} from '../common/validation';
import { DB, Db, withTransaction } from '../db/database.module';
import * as schema from '../db/schema';
import { enqueueOutbox, recordSubscriptionChange } from '../licenses/outbox';
import { Actor } from '../operators/operators.service';
import { computeEntitlements, LimitValue, storedEffectiveModules } from './entitlements';
import { entitlementError, limitMapOf, limitPairs, loadCatalog, moduleListOf } from './plan-input';

export interface PlanView {
  id: string;
  createdAt: string;
  productId: string;
  name: string;
  modules: string[];
  limits: Record<string, LimitValue>;
  priceMinor: number;
  currency: string;
  period: string;
  trialDays: number;
  active: boolean;
}

type Row = typeof schema.plan.$inferSelect;
type Fields = Omit<PlanView, 'id' | 'createdAt' | 'productId'>;

const FIELDS = ['name', 'modules', 'limits', 'priceMinor', 'currency', 'period', 'trialDays', 'active'] as const;
// Owner decision: plans are priced in RSD only. Old EUR plans (the table still allows them) can be edited as
// long as their currency stays what it is; nothing can be moved to EUR or created in it.
const CURRENCIES = ['RSD'];
const LEGACY_CURRENCIES = ['RSD', 'EUR'];
const PERIODS = ['month', 'year'];

const fieldsOf = (r: Row): Fields => ({
  name: r.name,
  modules: [...r.modules].sort(),
  limits: limitMapOf('limits', r.limits),
  priceMinor: r.priceMinor,
  currency: r.currency,
  period: r.period,
  trialDays: r.trialDays,
  active: r.active,
});

// Audit snapshot: explicit allow-list, fixed order, limits as pairs (see limitPairs).
const auditView = (r: Row) => ({ productId: r.productId, ...fieldsOf(r), limits: limitPairs(fieldsOf(r).limits) });

const view = (r: Row): PlanView => ({ id: r.id, createdAt: r.createdAt.toISOString(), productId: r.productId, ...fieldsOf(r) });

// Money is integer minor units. typeof + isSafeInteger rejects floats, strings
// and anything a double could not hold exactly.
function priceOf(v: unknown): number {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0) {
    throw unprocessable('Cena mora biti ceo nenegativan broj u najmanjoj jedinici valute (npr. para).', 'invalid_price');
  }
  return v;
}

function oneOf(label: string, v: unknown, allowed: string[]): string {
  if (typeof v !== 'string' || !allowed.includes(v)) {
    throw unprocessable(`Polje "${label}" mora biti jedna od vrednosti: ${allowed.join(', ')}.`);
  }
  return v;
}

function trialDaysOf(v: unknown): number {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > 365) {
    throw unprocessable('Polje "trialDays" mora biti ceo broj od 0 do 365.');
  }
  return v;
}

function activeOf(v: unknown): boolean {
  if (typeof v !== 'boolean') throw unprocessable('Polje "active" mora biti true ili false.');
  return v;
}

const sameSet = (a: string[], b: string[]) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());

@Injectable()
export class PlansService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly audit: AuditService,
  ) {}

  async create(productId: string, body: unknown, actor: Actor): Promise<PlanView> {
    const b = asRecord(body);
    rejectUnknownFields(b, FIELDS);
    const values = {
      name: requiredText('name', b.name, 200),
      modules: b.modules === undefined ? [] : moduleListOf('modules', b.modules),
      limits: b.limits === undefined ? {} : limitMapOf('limits', b.limits),
      priceMinor: priceOf(b.priceMinor),
      currency: oneOf('currency', b.currency, CURRENCIES),
      period: oneOf('period', b.period, PERIODS),
      trialDays: b.trialDays === undefined ? 0 : trialDaysOf(b.trialDays),
      active: b.active === undefined ? true : activeOf(b.active),
    };
    if (!UUID.test(productId)) throw this.productNotFound();

    try {
      return await withTransaction(this.db, async (tx) => {
        const [product] = await tx
          .select({ id: schema.product.id, status: schema.product.status })
          .from(schema.product)
          .where(eq(schema.product.id, productId));
        if (!product) throw this.productNotFound();
        if (product.status !== 'active') throw productArchived();
        // A plan must be a valid grant on its own: with no overrides and no
        // removals it has to compute, or no subscription on it ever could.
        const catalog = await loadCatalog(tx, productId);
        const rights = computeEntitlements({
          ...catalog,
          plan: { modules: values.modules, limits: values.limits },
          extraModules: [],
          removedModules: [],
          limitOverrides: {},
        });
        if (!rights.ok) throw entitlementError(rights);

        const [row] = await tx.insert(schema.plan).values({ productId, ...values }).returning();
        await this.audit.record(tx, {
          actorType: 'operator',
          actorId: actor.id,
          action: 'plan.create',
          entityType: 'plan',
          entityId: row.id,
          before: null,
          after: auditView(row),
          ip: actor.ip,
        });
        return view(row);
      });
    } catch (err) {
      return rethrowConstraintViolation(err);
    }
  }

  async list(productId: string, query: Record<string, unknown>): Promise<{ items: PlanView[]; nextCursor: string | null }> {
    const limit = parseLimit(query.limit);
    const cursor = parseCursor(query.cursor);
    if (!UUID.test(productId)) throw this.productNotFound();
    const rows = await this.db
      .select({ row: schema.plan, ts: sql<string>`${schema.plan.createdAt}::text` })
      .from(schema.plan)
      .where(and(eq(schema.plan.productId, productId), afterCursor(schema.plan.createdAt, schema.plan.id, cursor)))
      .orderBy(desc(schema.plan.createdAt), desc(schema.plan.id))
      .limit(limit + 1);
    return toPage(
      rows.map((r) => ({ item: view(r.row), ts: r.ts, id: r.row.id })),
      limit,
    );
  }

  async get(productId: string, id: string): Promise<PlanView> {
    if (!UUID.test(productId) || !UUID.test(id)) throw this.notFound();
    const [row] = await this.db
      .select()
      .from(schema.plan)
      .where(and(eq(schema.plan.id, id), eq(schema.plan.productId, productId)));
    if (!row) throw this.notFound();
    return view(row);
  }

  async patch(productId: string, id: string, body: unknown, actor: Actor): Promise<PlanView> {
    const b = asRecord(body);
    rejectUnknownFields(b, FIELDS);
    const changes: Partial<Fields> = {};
    if (b.name !== undefined) changes.name = requiredText('name', b.name, 200);
    if (b.modules !== undefined) changes.modules = moduleListOf('modules', b.modules);
    if (b.limits !== undefined) changes.limits = limitMapOf('limits', b.limits);
    if (b.priceMinor !== undefined) changes.priceMinor = priceOf(b.priceMinor);
    if (b.currency !== undefined) changes.currency = oneOf('currency', b.currency, LEGACY_CURRENCIES);
    if (b.period !== undefined) changes.period = oneOf('period', b.period, PERIODS);
    if (b.trialDays !== undefined) changes.trialDays = trialDaysOf(b.trialDays);
    if (b.active !== undefined) changes.active = activeOf(b.active);
    if (Object.keys(changes).length === 0) throw unprocessable('Navedite bar jedno polje za izmenu.');
    if (!UUID.test(productId) || !UUID.test(id)) throw this.notFound();

    try {
      return await withTransaction(this.db, async (tx) => {
        // NO KEY UPDATE, not UPDATE: the subscription writers share-lock this
        // row and hold NO KEY UPDATE on a subscription, and the change-feed
        // inserts below take KEY SHARE on subscriptions. These modes conflict
        // with each other in one direction only, so the plan-first lock order
        // cannot deadlock against a concurrent subscription PATCH.
        const [current] = await tx
          .select()
          .from(schema.plan)
          .where(and(eq(schema.plan.id, id), eq(schema.plan.productId, productId)))
          .for('no key update');
        if (!current) throw this.notFound();
        const before = fieldsOf(current);
        if (changes.currency !== undefined && changes.currency !== before.currency) oneOf('currency', changes.currency, CURRENCIES);
        const after: Fields = { ...before, ...changes };
        if (JSON.stringify(before) === JSON.stringify(after)) return view(current);

        // The stored plan keeps its own deprecated modules/limits; only newly
        // added ones are refused (computeEntitlements, `previous`).
        const catalog = await loadCatalog(tx, productId);
        const modulesChanged = !sameSet(before.modules, after.modules);
        const rights = computeEntitlements({
          ...catalog,
          // A limits-only or price-only edit must not be blocked by dependency
          // drift in a module list it did not touch, but its limits are still
          // checked against the limit types.
          plan: { modules: modulesChanged ? after.modules : [], limits: after.limits },
          extraModules: [],
          removedModules: [],
          limitOverrides: {},
          previous: {
            modules: storedEffectiveModules(catalog.modules, before.modules, [], []),
            limitKeys: Object.keys(before.limits),
          },
        });
        if (!rights.ok) throw entitlementError(rights);

        // A change to the plan's modules or limits changes what every live
        // subscription on it is entitled to. Each must still be a valid grant,
        // and each must be announced to the consumers of the change feed.
        const affects = modulesChanged || JSON.stringify(before.limits) !== JSON.stringify(after.limits);
        const live = affects
          ? await tx
              .select()
              .from(schema.subscription)
              .where(and(eq(schema.subscription.planId, id), ne(schema.subscription.status, 'cancelled')))
          : [];
        // Only a module change can invalidate a subscription's grant; a limits-only
        // edit is still announced below but not re-validated.
        for (const sub of modulesChanged ? live : []) {
          const subRights = computeEntitlements({
            ...catalog,
            plan: { modules: after.modules, limits: after.limits },
            extraModules: sub.extraModules,
            removedModules: sub.removedModules,
            limitOverrides: limitMapOf('limitOverrides', sub.limitOverrides),
            previous: {
              modules: storedEffectiveModules(catalog.modules, before.modules, sub.extraModules, sub.removedModules),
              limitKeys: [...Object.keys(before.limits), ...Object.keys(limitMapOf('limitOverrides', sub.limitOverrides))],
            },
          });
          if (!subRights.ok) {
            throw entitlementError(subRights, `Izmena plana bi pokvarila postojeću pretplatu ${sub.id}:`);
          }
        }

        const [row] = await tx
          .update(schema.plan)
          .set(changes)
          .where(eq(schema.plan.id, id))
          .returning();
        await this.audit.record(tx, {
          actorType: 'operator',
          actorId: actor.id,
          action: 'plan.update',
          entityType: 'plan',
          entityId: id,
          before: auditView(current),
          after: auditView(row),
          ip: actor.ip,
        });
        for (const sub of live) {
          await recordSubscriptionChange(tx, {
            productId,
            clientId: sub.clientId,
            subscriptionId: sub.id,
            kind: 'updated',
          });
          await enqueueOutbox(tx, 'subscription.changed', { subscriptionId: sub.id });
        }
        return view(row);
      });
    } catch (err) {
      return rethrowConstraintViolation(err);
    }
  }

  private notFound(): DomainError {
    return new DomainError('plan_not_found', 'Plan nije pronađen.', 404);
  }

  private productNotFound(): DomainError {
    return new DomainError('product_not_found', 'Proizvod nije pronađen.', 404);
  }
}
