import { Inject, Injectable } from '@nestjs/common';
import { and, asc, eq, gt, ne } from 'drizzle-orm';
import { DomainError } from '../common/errors';
import { parseLimit, single } from '../common/pagination';
import { asRecord, rejectUnknownFields, unprocessable, UUID } from '../common/validation';
import { DB, Db, withTransaction } from '../db/database.module';
import * as schema from '../db/schema';

const DAY_MS = 86_400_000;
import { LimitValue } from '../plans/entitlements';
import { storedSubscriptionRights } from '../plans/subscription-rights';

export const MAX_CHANGES_PAGE = 500;

export type LicenseCheck =
  | {
      status: 'active';
      subscriptionStatus: string;
      modules: string[];
      limits: Record<string, LimitValue>;
      currentPeriodEnd: string;
      graceUntil: string;
    }
  | { status: 'expired'; modules: []; limits: Record<string, never>; currentPeriodEnd: string; graceUntil: string }
  | { status: 'suspended' | 'none'; modules: []; limits: Record<string, never> }
  | { status: 'error'; code: string };

// Allow-list: a status added later is "none" until someone decides what it grants.
const LIVE_STATUSES = ['trial', 'active', 'past_due'];

@Injectable()
export class HostedApiService {
  constructor(@Inject(DB) private readonly db: Db) {}

  // seq is a global bigserial, so it is monotone but not dense per product:
  // a client resumes from `nextSince` and never assumes consecutive numbers.
  async changes(productId: string, query: Record<string, unknown>) {
    const since = parseSince(query.since);
    const limit = parseLimit(query.limit, MAX_CHANGES_PAGE);
    const rows = await this.db
      .select({
        seq: schema.subscriptionChange.seq,
        kind: schema.subscriptionChange.kind,
        clientId: schema.subscriptionChange.clientId,
        subscriptionId: schema.subscriptionChange.subscriptionId,
      })
      .from(schema.subscriptionChange)
      .where(and(eq(schema.subscriptionChange.productId, productId), gt(schema.subscriptionChange.seq, since)))
      .orderBy(asc(schema.subscriptionChange.seq))
      .limit(limit);
    return { changes: rows, nextSince: rows.length > 0 ? rows[rows.length - 1].seq : since };
  }

  // The product is the token's, never the caller's: a hosted service for one
  // product must not learn what a client holds in another.
  async check(productId: string, body: unknown): Promise<LicenseCheck> {
    const b = asRecord(body);
    rejectUnknownFields(b, ['clientId']);
    if (typeof b.clientId !== 'string' || !UUID.test(b.clientId)) {
      throw unprocessable('Polje "clientId" mora biti UUID.');
    }
    const clientId = b.clientId;

    return withTransaction(this.db, async (tx): Promise<LicenseCheck> => {
      // At most one non-cancelled subscription per client and product (unique index).
      const [sub] = await tx
        .select()
        .from(schema.subscription)
        .where(
          and(
            eq(schema.subscription.clientId, clientId),
            eq(schema.subscription.productId, productId),
            ne(schema.subscription.status, 'cancelled'),
          ),
        );
      if (!sub) return { status: 'none', modules: [], limits: {} };
      if (sub.status === 'suspended') return { status: 'suspended', modules: [], limits: {} };
      if (!LIVE_STATUSES.includes(sub.status)) return { status: 'none', modules: [], limits: {} };

      // The same end an on-prem licence carries: the paid period plus the
      // product's grace. Past it the answer is "expired", exactly as an
      // installation's evaluateLicense would say (Ruling R18); without this a
      // hosted product whose subscription nobody cancelled would keep granting
      // its modules forever.
      const [prod] = await tx
        .select({ graceDays: schema.product.graceDays })
        .from(schema.product)
        .where(eq(schema.product.id, productId));
      if (!prod) throw new Error('Integrity error: subscription without product');
      const currentPeriodEnd = sub.currentPeriodEnd.toISOString();
      const graceUntilDate = new Date(sub.currentPeriodEnd.getTime() + prod.graceDays * DAY_MS);
      const graceUntil = graceUntilDate.toISOString();
      if (Date.now() > graceUntilDate.getTime()) {
        return { status: 'expired', modules: [], limits: {}, currentPeriodEnd, graceUntil };
      }

      try {
        const rights = await storedSubscriptionRights(tx, sub);
        return {
          status: 'active',
          subscriptionStatus: sub.status,
          modules: rights.modules,
          limits: rights.limits,
          currentPeriodEnd,
          graceUntil,
        };
      } catch (err) {
        // Catalogue drift: say so rather than invent modules the stored grant
        // can no longer justify. Anything else is a real fault and stays a 500.
        if (err instanceof DomainError && err.status === 422) return { status: 'error', code: err.code };
        throw err;
      }
    });
  }
}

function parseSince(raw: unknown): number {
  const s = single('since', raw);
  if (s === undefined) return 0;
  const n = Number(s);
  if (!/^\d+$/.test(s) || !Number.isSafeInteger(n)) {
    throw new DomainError('validation_error', 'Parametar "since" mora biti nenegativan ceo broj.', 400);
  }
  return n;
}
