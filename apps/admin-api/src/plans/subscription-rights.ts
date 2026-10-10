import { eq } from 'drizzle-orm';
import { Tx } from '../db/database.module';
import * as schema from '../db/schema';
import { unprocessable } from '../common/validation';
import { computeEntitlements, LimitValue, storedEffectiveModules } from './entitlements';
import { entitlementError, limitMapOf, loadCatalog } from './plan-input';

type SubscriptionRow = typeof schema.subscription.$inferSelect;

// What a STORED subscription grants right now, for callers that must not change
// the grant (licence issuing). `previous` is the stored effective set, so a
// module or limit the catalogue has since retired stays granted to a
// subscription that already had it; only a genuinely new grant of a retired one
// would be refused. If the catalogue has changed so the stored grant no longer
// computes at all, this throws the entitlement error (422) rather than issuing
// a licence for rights nobody can currently justify.
export async function storedSubscriptionRights(
  tx: Tx,
  sub: Pick<SubscriptionRow, 'planId' | 'productId' | 'extraModules' | 'removedModules' | 'limitOverrides'>,
): Promise<{ modules: string[]; limits: Record<string, LimitValue> }> {
  const [plan] = await tx.select().from(schema.plan).where(eq(schema.plan.id, sub.planId));
  if (!plan) throw unprocessable('Plan nije pronađen.', 'plan_not_found');
  const catalog = await loadCatalog(tx, sub.productId);
  const planLimits = limitMapOf('limits', plan.limits);
  const overrides = limitMapOf('limitOverrides', sub.limitOverrides);
  const rights = computeEntitlements({
    ...catalog,
    plan: { modules: plan.modules, limits: planLimits },
    extraModules: sub.extraModules,
    removedModules: sub.removedModules,
    limitOverrides: overrides,
    previous: {
      modules: storedEffectiveModules(catalog.modules, plan.modules, sub.extraModules, sub.removedModules),
      limitKeys: [...Object.keys(planLimits), ...Object.keys(overrides)],
    },
  });
  if (!rights.ok) throw entitlementError(rights);
  return { modules: rights.modules, limits: rights.limits };
}
