import { Inject, Injectable } from '@nestjs/common';
import { and, asc, eq, exists, gt, ne, sql } from 'drizzle-orm';
import { DomainError } from '../common/errors';
import { parseLimit, single } from '../common/pagination';
import { asRecord, rejectUnknownFields, unprocessable, UUID } from '../common/validation';
import { DB, Db, withTransaction } from '../db/database.module';
import * as schema from '../db/schema';
import { InstallationsService } from '../installations/installations.service';
import type { AuthenticatedServiceToken } from '../service-tokens/service-token.guard';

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
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly installations: InstallationsService,
  ) {}

  // A child reads the client behind a subscription it serves. "Serves" is any
  // subscription to the token's product, cancelled included (the child may
  // still hold the restaurant it created); a client known only through another
  // product is indistinguishable from one that does not exist. Only the
  // identity fields a child needs: no notes, no SEF id.
  async getClient(productId: string, rawClientId: string) {
    const clientId = parseClientId(rawClientId);
    const [row] = await this.db
      .select({
        id: schema.client.id,
        name: schema.client.name,
        legalName: schema.client.legalName,
        pib: schema.client.pib,
        email: schema.client.contactEmail,
        address: schema.client.address,
        status: schema.client.status,
      })
      .from(schema.client)
      .where(
        and(
          eq(schema.client.id, clientId),
          exists(
            this.db
              .select({ one: sql`1` })
              .from(schema.subscription)
              .where(and(eq(schema.subscription.clientId, schema.client.id), eq(schema.subscription.productId, productId))),
          ),
        ),
      );
    if (!row) throw clientNotFound();
    return row;
  }

  // Asks for an on-prem installation (the gateway of one restaurant) on the
  // client's subscription to the token's product. The limit, the delivery-kind
  // rule, the audit row and the one-time code all come from the operator path's
  // InstallationsService.create, so the two entrances cannot drift apart; this
  // method only resolves WHICH subscription and WHO is acting.
  async requestInstallation(token: AuthenticatedServiceToken, body: unknown, ip?: string) {
    const b = asRecord(body);
    rejectUnknownFields(b, ['clientId', 'name']);
    if (typeof b.clientId !== 'string' || !UUID.test(b.clientId)) {
      throw unprocessable('Polje "clientId" mora biti UUID.');
    }

    const subs = await this.db
      .select({ id: schema.subscription.id, status: schema.subscription.status })
      .from(schema.subscription)
      .where(and(eq(schema.subscription.clientId, b.clientId), eq(schema.subscription.productId, token.productId)));
    // No subscription to THIS product at all: the client is not ours to know.
    if (subs.length === 0) throw clientNotFound();
    // At most one non-cancelled subscription per client and product (unique
    // index). create() re-reads and locks it, so a status change between this
    // lookup and the lock is judged there, not here.
    const live = subs.find((s) => s.status !== 'cancelled');
    if (!live) {
      throw new DomainError(
        'subscription_not_live',
        'Pretplata nije aktivna (probna ili aktivna) i ne može dobiti novu instalaciju.',
        409,
      );
    }

    // kind is fixed here, never taken from the body: a child's gateway is on_prem.
    const created = await this.installations.create(
      live.id,
      { kind: 'on_prem', name: b.name },
      { id: token.id, name: token.name, kind: 'service', ip },
    );
    return {
      installationId: created.id,
      activationCode: created.activationCode,
      activationCodeExpiresAt: created.activationCodeExpiresAt,
    };
  }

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

const clientNotFound = () => new DomainError('client_not_found', 'Klijent nije pronađen.', 404);

// A malformed id gets the same answer as an unknown one: the caller learns
// nothing about which ids exist.
function parseClientId(raw: unknown): string {
  if (typeof raw !== 'string' || !UUID.test(raw)) throw clientNotFound();
  return raw;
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
