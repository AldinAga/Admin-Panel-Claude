import { Inject, Injectable } from '@nestjs/common';
import { and, desc, eq, sql } from 'drizzle-orm';
import { DomainError } from '../common/errors';
import { afterCursor, parseCursor, parseLimit, single, toPage } from '../common/pagination';
import { UUID } from '../common/validation';
import { DB, Db } from '../db/database.module';
import * as schema from '../db/schema';
import { parseSilentAfterMinutes } from '../config';
import { silentPredicate } from '../fleet/silent';
import { describeReason, LICENCE_STATE_FILTERS, licenceReasonSql, reasonsOfFilter, type LicenceState } from './licence-state';

export const INSTALLATION_STATUSES = ['pending', 'active', 'revoked'] as const;
const DETAIL_LICENSES = 50;

export interface InstallationListItem {
  id: string;
  subscriptionId: string;
  clientId: string;
  clientName: string;
  productKey: string;
  kind: string;
  name: string;
  status: string;
  version: string | null;
  releaseChannel: string;
  lastHeartbeatAt: string | null;
  createdAt: string;
  latestRevision: number | null;
  latestValidUntil: string | null;
  latestGraceUntil: string | null;
  latestIssuedAt: string | null;
  // The newest licence judged by the verifier's rule (licence-state.ts); null while no licence exists.
  licenceState: LicenceState | null;
  licenceCause: string | null;
  // The shared D1 rule (fleet/silent.ts), so no screen recomputes it.
  silent: boolean;
}

export interface LicenseSummary {
  revision: number;
  issuedAt: string;
  validUntil: string;
  keyId: string;
  // Hourly re-signs (same rights, new issued_at) after this revision, and the newest signature among them.
  resigned: number;
  lastSignedAt: string;
  subscriptionStatus: unknown;
  modules: unknown;
  limits: unknown;
  expiryMode: unknown;
}

export interface InstallationDetail extends InstallationListItem {
  publicKey: string | null;
  licenses: LicenseSummary[];
  activationCodeActive: boolean;
}

const invalid = (message: string) => new DomainError('validation_error', message, 400);

function uuidFilter(name: string, raw: unknown): string | undefined {
  const v = single(name, raw);
  if (v === undefined) return undefined;
  if (!UUID.test(v)) throw invalid(`Parametar "${name}" mora biti ispravan identifikator.`);
  return v;
}

function licenceStateFilter(raw: unknown): (typeof LICENCE_STATE_FILTERS)[number] | undefined {
  const v = single('licenceState', raw);
  if (v === undefined) return undefined;
  if (!(LICENCE_STATE_FILTERS as readonly string[]).includes(v)) {
    throw invalid('Stanje licence mora biti "valid", "grace", "expired", "locked" ili "none".');
  }
  return v as (typeof LICENCE_STATE_FILTERS)[number];
}

function statusFilter(raw: unknown): string | undefined {
  const v = single('status', raw);
  if (v === undefined) return undefined;
  if (!(INSTALLATION_STATUSES as readonly string[]).includes(v)) {
    throw invalid('Status mora biti "pending", "active" ili "revoked".');
  }
  return v;
}

const iso = (d: Date | null): string | null => (d ? d.toISOString() : null);

// Read-only. Never selects envelope or code_hash: the licence list is rebuilt
// from the stored payload and the activation code is reduced to a boolean, so
// a column added to those tables later cannot leak through a select-all.
@Injectable()
export class InstallationsReadService {
  constructor(@Inject(DB) private readonly db: Db) {}

  private select(now: Date) {
    const i = schema.installation;
    return this.db
      .select({
        id: i.id,
        subscriptionId: i.subscriptionId,
        clientId: schema.client.id,
        clientName: schema.client.name,
        productKey: schema.product.key,
        kind: i.kind,
        name: i.name,
        status: i.status,
        version: i.version,
        releaseChannel: i.releaseChannel,
        lastHeartbeatAt: i.lastHeartbeatAt,
        createdAt: i.createdAt,
        publicKey: i.publicKey,
        ts: sql<string>`${i.createdAt}::text`,
        // Same query, no N+1: the newest licence per installation.
        latestRevision: sql<number | null>`(SELECT max(l.revision) FROM license l WHERE l.installation_id = ${i.id})`,
        silent: sql<boolean>`${silentPredicate(sql`installation`, parseSilentAfterMinutes(process.env))}`,
        latestValidUntil: sql<string | null>`(SELECT l.valid_until::text FROM license l WHERE l.installation_id = ${i.id} ORDER BY l.revision DESC LIMIT 1)`,
        latestIssuedAt: sql<string | null>`(SELECT l.issued_at::text FROM license l WHERE l.installation_id = ${i.id} ORDER BY l.revision DESC LIMIT 1)`,
        latestGraceUntil: sql<string | null>`(SELECT l.payload->>'grace_until' FROM license l WHERE l.installation_id = ${i.id} ORDER BY l.revision DESC LIMIT 1)`,
        licenceReason: sql<string | null>`${licenceReasonSql(now)}`,
      })
      .from(i)
      .innerJoin(schema.subscription, eq(schema.subscription.id, i.subscriptionId))
      .innerJoin(schema.client, eq(schema.client.id, schema.subscription.clientId))
      .innerJoin(schema.product, eq(schema.product.id, schema.subscription.productId));
  }

  private item(r: Awaited<ReturnType<InstallationsReadService['select']>>[number]): InstallationListItem {
    const verdict = describeReason(r.licenceReason);
    return {
      licenceState: verdict.state,
      licenceCause: verdict.cause,
      latestIssuedAt: r.latestIssuedAt === null ? null : new Date(r.latestIssuedAt).toISOString(),
      latestGraceUntil: r.latestGraceUntil === null ? null : new Date(r.latestGraceUntil).toISOString(),
      id: r.id,
      subscriptionId: r.subscriptionId,
      clientId: r.clientId,
      clientName: r.clientName,
      productKey: r.productKey,
      kind: r.kind,
      name: r.name,
      status: r.status,
      version: r.version,
      releaseChannel: r.releaseChannel,
      lastHeartbeatAt: iso(r.lastHeartbeatAt),
      createdAt: r.createdAt.toISOString(),
      latestRevision: r.latestRevision === null ? null : Number(r.latestRevision),
      silent: r.silent,
      // The subquery is cast to text above, so it must be re-parsed to ISO.
      latestValidUntil: r.latestValidUntil === null ? null : new Date(r.latestValidUntil).toISOString(),
    };
  }

  // `now` is a parameter so a test can fix the clock; the controller never passes it.
  async list(query: Record<string, unknown>, now = new Date()): Promise<{ items: InstallationListItem[]; nextCursor: string | null }> {
    const limit = parseLimit(query.limit);
    const cursor = parseCursor(query.cursor);
    const clientId = uuidFilter('clientId', query.clientId);
    const subscriptionId = uuidFilter('subscriptionId', query.subscriptionId);
    const productId = uuidFilter('productId', query.productId);
    const status = statusFilter(query.status);
    const licenceFilter = licenceStateFilter(query.licenceState);
    const wanted = licenceFilter ? reasonsOfFilter(licenceFilter) : undefined;
    const reason = licenceReasonSql(now);
    const i = schema.installation;
    const rows = await this.select(now)
      .where(
        and(
          wanted === 'none' ? sql`${reason} IS NULL` : undefined,
          Array.isArray(wanted) ? sql`${reason} IN (${sql.join(wanted.map((w) => sql`${w}`), sql`, `)})` : undefined,
          clientId ? eq(schema.subscription.clientId, clientId) : undefined,
          subscriptionId ? eq(i.subscriptionId, subscriptionId) : undefined,
          productId ? eq(schema.subscription.productId, productId) : undefined,
          status ? eq(i.status, status) : undefined,
          afterCursor(i.createdAt, i.id, cursor),
        ),
      )
      .orderBy(desc(i.createdAt), desc(i.id))
      .limit(limit + 1);
    return toPage(
      rows.map((r) => ({ item: this.item(r), ts: r.ts, id: r.id })),
      limit,
    );
  }

  async get(id: string, now = new Date()): Promise<InstallationDetail> {
    const notFound = () => new DomainError('installation_not_found', 'Instalacija nije pronađena.', 404);
    if (!UUID.test(id)) throw notFound();
    const [row] = await this.select(now).where(eq(schema.installation.id, id));
    if (!row) throw notFound();
    // Rights changes only: a revision that differs from the previous one in modules, limits, status,
    // expiry_mode, valid_until, grace_until or signing key (a rotation is a change, not a re-sign; the first
    // one always counts). Reads all revisions of this one installation (indexed by installation_id); a bound is a
    // recorded follow-up (retention of old hourly re-signs). Hourly re-signs (same rights, new issued_at)
    // are folded into the change they follow: `resigned` counts them, `lastSignedAt` is the newest signature.
    // So 50 entries are 50 real changes, however many hourly rows lie between them.
    const licenses = (
      await this.db.execute<{ revision: number; issued_at: string; valid_until: string; key_id: string; payload: unknown; resigned: number; last_signed_at: string }>(sql`
        WITH x AS (
          SELECT revision, issued_at, valid_until, key_id, payload, lag(payload) OVER w AS pp, lag(key_id) OVER w AS pk
          FROM license WHERE installation_id = ${id}
          WINDOW w AS (ORDER BY revision)
        ), y AS (
          SELECT *, (pp IS NULL
            OR key_id IS DISTINCT FROM pk
            OR payload->'expiry_mode' IS DISTINCT FROM pp->'expiry_mode'
            OR payload->'modules' IS DISTINCT FROM pp->'modules'
            OR payload->'limits' IS DISTINCT FROM pp->'limits'
            OR payload->'subscription_status' IS DISTINCT FROM pp->'subscription_status'
            OR payload->'valid_until' IS DISTINCT FROM pp->'valid_until'
            OR payload->'grace_until' IS DISTINCT FROM pp->'grace_until') AS chg
          FROM x
        ), z AS (
          SELECT *, sum(chg::int) OVER (ORDER BY revision) AS grp FROM y
        )
        SELECT h.revision, h.issued_at::text AS issued_at, h.valid_until::text AS valid_until, h.key_id, h.payload,
               (g.n - 1)::int AS resigned, g.last_issued::text AS last_signed_at
        FROM z h JOIN (SELECT grp, count(*) AS n, max(issued_at) AS last_issued FROM z GROUP BY grp) g ON g.grp = h.grp
        WHERE h.chg
        ORDER BY h.revision DESC
        LIMIT ${DETAIL_LICENSES}`)
    ).rows;
    const [{ active }] = (
      await this.db.execute<{ active: boolean }>(
        sql`SELECT EXISTS (SELECT 1 FROM activation_code WHERE installation_id = ${id} AND used_at IS NULL AND expires_at > now()) AS active`,
      )
    ).rows;
    return {
      ...this.item(row),
      publicKey: row.publicKey,
      licenses: licenses.map((x) => {
        const p = x.payload as Record<string, unknown>;
        return {
          revision: x.revision,
          issuedAt: new Date(x.issued_at).toISOString(),
          validUntil: new Date(x.valid_until).toISOString(),
          keyId: x.key_id,
          resigned: x.resigned,
          lastSignedAt: new Date(x.last_signed_at).toISOString(),
          subscriptionStatus: p.subscription_status ?? null,
          modules: p.modules ?? [],
          limits: p.limits ?? {},
          expiryMode: p.expiry_mode ?? null,
        };
      }),
      activationCodeActive: active === true,
    };
  }
}
