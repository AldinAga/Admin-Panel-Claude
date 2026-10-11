import { and, eq, sql } from 'drizzle-orm';
import { DomainError } from '../common/errors';
import { asRecord, rejectUnknownFields, UUID } from '../common/validation';
import { Db, Tx, withTransaction } from '../db/database.module';
import * as schema from '../db/schema';
import { LimitValue, mergeLimits, storedEffectiveModules } from '../plans/entitlements';
import { limitMapOf, loadCatalog, moduleListOf } from '../plans/plan-input';
import { storedSubscriptionRights } from '../plans/subscription-rights';
import { evaluateSubscriptionChange, planIdOf, Rights, statusOf, SubscriptionChange } from './subscriptions.service';

export interface PreviewInput {
  subscriptionId?: string;
  clientId?: string;
  planId: string;
  extraModules?: string[];
  removedModules?: string[];
  limitOverrides?: Record<string, LimitValue>;
  status?: ReturnType<typeof statusOf>;
}

export type PreviewResult =
  | {
      ok: true;
      modules: string[];
      limits: Record<string, LimitValue>;
      added: string[];
      removed: string[];
      limitsChanged: string[];
      affectedInstallations: number;
      // True when the catalogue has changed so the stored grant no longer
      // computes: 'before' then comes from the stored columns, not the rules.
      grantDrifted: boolean;
    }
  | { ok: false; code: string; detail: string };

const PREVIEW_FIELDS = ['subscriptionId', 'clientId', 'planId', 'extraModules', 'removedModules', 'limitOverrides', 'status'] as const;
const invalid = (message: string) => new DomainError('validation_error', message, 400);

// Request-shape validation only. Every rule about what a change MAY do lives in
// evaluateSubscriptionChange, which the real create/PATCH also run.
export function parsePreviewBody(body: unknown): PreviewInput {
  const b = asRecord(body);
  rejectUnknownFields(b, PREVIEW_FIELDS);
  const hasSub = b.subscriptionId !== undefined;
  const hasClient = b.clientId !== undefined;
  if (hasSub === hasClient) throw invalid('Navedite tačno jedno od polja "subscriptionId" i "clientId".');
  for (const name of ['subscriptionId', 'clientId'] as const) {
    const v = b[name];
    if (v !== undefined && (typeof v !== 'string' || !UUID.test(v))) throw invalid(`Polje "${name}" mora biti ispravan identifikator.`);
  }
  return {
    subscriptionId: b.subscriptionId as string | undefined,
    clientId: b.clientId as string | undefined,
    planId: planIdOf(b.planId),
    extraModules: b.extraModules === undefined ? undefined : moduleListOf('extraModules', b.extraModules),
    removedModules: b.removedModules === undefined ? undefined : moduleListOf('removedModules', b.removedModules),
    limitOverrides: b.limitOverrides === undefined ? undefined : limitMapOf('limitOverrides', b.limitOverrides),
    status: b.status === undefined ? undefined : statusOf(b.status),
  };
}

// The fallback for a subscription whose stored grant no longer computes: what it
// holds today, read straight from the stored columns WITHOUT recomputing it
// through the rules, so a catalogue that has drifted under a live subscription
// does not stop the operator from seeing (or cancelling) what it currently has.
async function storedRights(tx: Tx, sub: typeof schema.subscription.$inferSelect): Promise<Rights> {
  const [plan] = await tx.select().from(schema.plan).where(eq(schema.plan.id, sub.planId));
  const catalog = await loadCatalog(tx, sub.productId);
  return {
    modules: storedEffectiveModules(catalog.modules, plan.modules, sub.extraModules, sub.removedModules),
    limits: mergeLimits(limitMapOf('limits', plan.limits), limitMapOf('limitOverrides', sub.limitOverrides)),
  };
}

// What the subscription grants today, as an operator should see it: the same
// "before" the preview diffs against. Licence issuing is the source of truth
// (storedSubscriptionRights); when the catalogue has drifted so issuing would
// refuse, fall back to the stored set and say so rather than hiding the row.
export async function currentRights(
  tx: Tx,
  sub: typeof schema.subscription.$inferSelect,
): Promise<{ rights: Rights; grantDrifted: boolean }> {
  try {
    return { rights: await storedSubscriptionRights(tx, sub), grantDrifted: false };
  } catch (e) {
    if (!(e instanceof DomainError)) throw e;
    return { rights: await storedRights(tx, sub), grantDrifted: true };
  }
}

const diffKeys = (a: Record<string, LimitValue>, b: Record<string, LimitValue>): string[] =>
  [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((k) => !(k in a) || !(k in b) || a[k] !== b[k]).sort();

// Tells an operator, before saving, what a subscription change would do - or why
// it would be refused. It never writes: the transaction is READ ONLY, so a
// future edit to this path that tried to write would fail loudly instead of
// leaving a trace behind a "preview".
export async function previewRights(db: Db, input: PreviewInput): Promise<PreviewResult> {
  return withTransaction(db, async (tx) => {
    await tx.execute(sql`SET TRANSACTION READ ONLY`);

    if (input.subscriptionId !== undefined) {
      const [current] = await tx.select().from(schema.subscription).where(eq(schema.subscription.id, input.subscriptionId));
      if (!current) return { ok: false, code: 'subscription_not_found', detail: 'Pretplata nije pronađena.' };
      const changes: Extract<SubscriptionChange, { kind: 'patch' }>['changes'] = { planId: input.planId };
      if (input.extraModules !== undefined) changes.extraModules = input.extraModules;
      if (input.removedModules !== undefined) changes.removedModules = input.removedModules;
      if (input.limitOverrides !== undefined) changes.limitOverrides = input.limitOverrides;
      if (input.status !== undefined) changes.status = input.status;

      const decision = await evaluateSubscriptionChange(tx, { kind: 'patch', current, changes }, { lock: false });
      if (!decision.ok) return { ok: false, code: decision.code, detail: decision.detail };

      // 'Before' is what licence issuing would grant today, so the diff matches
      // what installations really receive (see currentRights for the fallback).
      const { rights: before, grantDrifted } = await currentRights(tx, current);
      if (decision.kind !== 'patch') throw new Error('unreachable');
      // No-op and status-only changes recompute nothing: no module changes.
      const after = decision.noop || decision.rights === null ? before : decision.rights;
      const [{ n }] = await tx
        .select({ n: sql<number>`count(*)::int` })
        .from(schema.installation)
        .where(and(eq(schema.installation.subscriptionId, current.id), eq(schema.installation.status, 'active')));
      return {
        ok: true,
        modules: after.modules,
        limits: after.limits,
        added: after.modules.filter((m) => !before.modules.includes(m)),
        removed: before.modules.filter((m) => !after.modules.includes(m)),
        limitsChanged: diffKeys(before.limits, after.limits),
        affectedInstallations: n,
        grantDrifted,
      };
    }

    const decision = await evaluateSubscriptionChange(
      tx,
      {
        kind: 'create',
        clientId: input.clientId!,
        values: {
          planId: input.planId,
          extraModules: input.extraModules ?? [],
          removedModules: input.removedModules ?? [],
          limitOverrides: input.limitOverrides ?? {},
          status: input.status ?? 'active',
        },
      },
      { lock: false },
    );
    if (!decision.ok) return { ok: false, code: decision.code, detail: decision.detail };
    if (decision.kind !== 'create') throw new Error('unreachable');
    return {
      ok: true,
      modules: decision.rights.modules,
      limits: decision.rights.limits,
      added: decision.rights.modules,
      removed: [],
      limitsChanged: Object.keys(decision.rights.limits).sort(),
      affectedInstallations: 0,
      grantDrifted: false,
    };
  });
}
