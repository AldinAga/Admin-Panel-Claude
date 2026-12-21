import { Inject, Injectable, Logger } from '@nestjs/common';
import { and, asc, eq, exists, gt, ne, sql } from 'drizzle-orm';
import { DomainError } from '../common/errors';
import { parseLimit, single } from '../common/pagination';
import { asRecord, rejectUnknownFields, unprocessable, UUID } from '../common/validation';
import { DB, Db, Tx, withTransaction } from '../db/database.module';
import * as schema from '../db/schema';
import { InstallationsService } from '../installations/installations.service';
import { KEY_ROTATION_LOCK, KeysService } from '../keys/keys.service';
import type { AuthenticatedServiceToken } from '../service-tokens/service-token.guard';
import {
  CHECK_MAX_AGE_MS,
  NONCE_PATTERN,
  signLicenseCheck,
  type LicenseCheckEnvelope,
  type LicenseCheckPayload,
  type Signer,
} from '@platform/licensing';
import { LimitValue } from '../plans/entitlements';
import { storedSubscriptionRights } from '../plans/subscription-rights';

const DAY_MS = 86_400_000;

export const MAX_CHANGES_PAGE = 500;

export type LicenseCheck =
  | {
      status: 'active';
      subscriptionStatus: LiveStatus;
      modules: string[];
      limits: Record<string, LimitValue>;
      currentPeriodEnd: string;
      graceUntil: string;
    }
  | { status: 'expired'; modules: []; limits: Record<string, never>; currentPeriodEnd: string; graceUntil: string }
  | { status: 'suspended' | 'none'; modules: []; limits: Record<string, never> }
  | { status: 'error'; code: string };

// Allow-list: a status added later is "none" until someone decides what it grants.
const LIVE_STATUSES = ['trial', 'active', 'past_due'] as const;
type LiveStatus = (typeof LIVE_STATUSES)[number];
const isLive = (s: string): s is LiveStatus => (LIVE_STATUSES as readonly string[]).includes(s);

export const CHECK_INVALID = 'license_check_invalid';
type CheckContext = Parameters<typeof licenseCheckPayload>[1];

// Signs the answer. The kit refuses an answer a hub would reject with a TypeError that
// starts "signLicenseCheck: " (data we hold is not representable as a licence, e.g. a
// stored limit that is not a whole number). That is a data problem, not a bad request and
// not infrastructure: the client gets a signed `error` with no modules or limits, which a
// hub treats as an outage and holds its state. Any other failure (an unreadable key, say)
// is not caught here. Only the code is logged, never the values.
// Kit 0.5.2's copyJson throws TypeErrors WITHOUT that prefix ("non-finite number", "not a
// plain object", "too many nodes"). They are deliberately not caught: limits come from stored
// JSON (no NaN/Infinity) and evaluate() checks dates before formatting them, so we only build
// plain JSON. One of them means a bug of ours and must surface as a 500, not be signed away.
export function signCheck(
  result: LicenseCheck,
  ctx: CheckContext,
  signer: Signer,
  onInvalid: (code: string) => void = () => undefined,
): LicenseCheck & { signed: LicenseCheckEnvelope } {
  try {
    return { ...result, signed: signLicenseCheck(licenseCheckPayload(result, ctx), signer) };
  } catch (err) {
    if (!(err instanceof TypeError) || !err.message.startsWith('signLicenseCheck: ')) throw err;
    onInvalid(CHECK_INVALID);
    const error: LicenseCheck = { status: 'error', code: CHECK_INVALID };
    return { ...error, signed: signLicenseCheck(licenseCheckPayload(error, ctx), signer) };
  }
}

// The signed statement of one answer. Every field is always present (null when it
// does not apply); the kit's signLicenseCheck rejects the contradictory shapes.
export function licenseCheckPayload(
  result: LicenseCheck,
  ctx: { product: string; clientId: string; installationId: string | null; nonce: string | null; issuedAt: Date },
): LicenseCheckPayload {
  return {
    type: 'license_check',
    product: ctx.product,
    client_id: ctx.clientId,
    installation_id: ctx.installationId,
    nonce: ctx.nonce,
    result: result.status,
    subscription_status: 'subscriptionStatus' in result ? result.subscriptionStatus : null,
    modules: 'modules' in result ? result.modules : [],
    limits: 'limits' in result ? result.limits : {},
    current_period_end: 'currentPeriodEnd' in result ? result.currentPeriodEnd : null,
    grace_until: 'graceUntil' in result ? result.graceUntil : null,
    error_code: result.status === 'error' ? result.code : null,
    issued_at: ctx.issuedAt.toISOString(),
    expires_at: new Date(ctx.issuedAt.getTime() + CHECK_MAX_AGE_MS).toISOString(),
  };
}

@Injectable()
export class HostedApiService {
  private readonly logger = new Logger(HostedApiService.name);

  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly installations: InstallationsService,
    private readonly keys: KeysService,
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
  //
  // The answer carries the original unsigned fields (older hubs read those) plus
  // `signed`: the same result in an envelope signed by the active signing key,
  // bound to the product, client, optional installation and optional request
  // nonce, and stale after CHECK_MAX_AGE_MS. A hub that verifies ignores the
  // unsigned fields. No active key is a 503, never an unsigned "active".
  async check(productId: string, body: unknown): Promise<LicenseCheck & { signed: LicenseCheckEnvelope }> {
    const b = asRecord(body);
    rejectUnknownFields(b, ['clientId', 'installationId', 'nonce']);
    if (typeof b.clientId !== 'string' || !UUID.test(b.clientId)) {
      throw unprocessable('Polje "clientId" mora biti UUID.');
    }
    const clientId = b.clientId;
    const installationId = optionalField(b.installationId, (v) => UUID.test(v), 'installationId', 'mora biti UUID');
    const nonce = optionalField(b.nonce, (v) => NONCE_PATTERN.test(v), 'nonce', 'mora imati 16 do 64 karaktera (A-Z, a-z, 0-9, _ i -)');

    return withTransaction(this.db, async (tx) => {
      // Shared, as an issuer takes it: a rotation cannot commit between reading
      // the signer and stamping issued_at, which would put the stamp outside
      // the key's window and make the answer unverifiable.
      await tx.execute(sql`SELECT pg_advisory_xact_lock_shared(${KEY_ROTATION_LOCK})`);
      const [prod] = await tx
        .select({ key: schema.product.key, graceDays: schema.product.graceDays })
        .from(schema.product)
        .where(eq(schema.product.id, productId));
      if (!prod) throw new Error('Integrity error: token without product');

      const seen: { subscriptionId?: string } = {};
      const result = await this.evaluate(tx, productId, prod.graceDays, clientId, installationId, seen);

      const signer = await this.keys.currentSigner(tx);
      const wall = new Date();
      const issuedAt = wall.getTime() < signer.activeFrom.getTime() ? signer.activeFrom : wall;
      // The subscription id says which tenant is affected; no values, modules or limits.
      return signCheck(result, { product: prod.key, clientId, installationId, nonce, issuedAt }, signer, (code) =>
        this.logger.warn(`licence check answered error: ${code} (subscription ${seen.subscriptionId ?? 'unknown'})`),
      );
    });
  }

  // `seen` reports the subscription it judged, so a later signing failure can name the tenant.
  private async evaluate(
    tx: Tx,
    productId: string,
    graceDays: number,
    clientId: string,
    installationId: string | null,
    seen: { subscriptionId?: string },
  ): Promise<LicenseCheck> {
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
    seen.subscriptionId = sub.id;
    // A signed answer names the installation, so it must be a live one of THIS
    // subscription: anything else is "none", as an unknown client is.
    if (installationId !== null) {
      const [inst] = await tx
        .select({ id: schema.installation.id })
        .from(schema.installation)
        .where(
          and(
            eq(schema.installation.id, installationId),
            eq(schema.installation.subscriptionId, sub.id),
            eq(schema.installation.status, 'active'),
          ),
        );
      if (!inst) return { status: 'none', modules: [], limits: {} };
    }
    if (sub.status === 'suspended') return { status: 'suspended', modules: [], limits: {} };
    if (!isLive(sub.status)) return { status: 'none', modules: [], limits: {} };

    // The same end an on-prem licence carries: the paid period plus the
    // product's grace. Past it the answer is "expired", exactly as an
    // installation's evaluateLicense would say (Ruling R18); without this a
    // hosted product whose subscription nobody cancelled would keep granting
    // its modules forever.
    const graceUntilDate = new Date(sub.currentPeriodEnd.getTime() + graceDays * DAY_MS);
    // A date that does not exist (or a grace so long it overflows) is bad data, not a reason for a 500.
    // Checked before toISOString, which throws a RangeError on an invalid Date.
    if (Number.isNaN(graceUntilDate.getTime()) || Number.isNaN(sub.currentPeriodEnd.getTime())) {
      return { status: 'error', code: CHECK_INVALID };
    }
    const currentPeriodEnd = sub.currentPeriodEnd.toISOString();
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
  }
}

// Absent or null is "not given"; anything else must be a string the check accepts.
function optionalField(raw: unknown, ok: (v: string) => boolean, name: string, rule: string): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string' || !ok(raw)) throw unprocessable(`Polje "${name}" ${rule}.`);
  return raw;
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
