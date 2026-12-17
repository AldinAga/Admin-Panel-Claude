import { Inject, Injectable } from '@nestjs/common';
import { and, desc, eq, sql } from 'drizzle-orm';
import { DomainError } from '../common/errors';
import { afterCursor, parseCursor, parseLimit, single, toPage } from '../common/pagination';
import { UUID } from '../common/validation';
import { DB, Db } from '../db/database.module';
import * as schema from '../db/schema';
import { parseSilentAfterMinutes } from '../config';
import { silentPredicate } from '../fleet/silent';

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
  // The shared D1 rule (fleet/silent.ts), so no screen recomputes it.
  silent: boolean;
}

export interface LicenseSummary {
  revision: number;
  issuedAt: string;
  validUntil: string;
  keyId: string;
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

  private select() {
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
      })
      .from(i)
      .innerJoin(schema.subscription, eq(schema.subscription.id, i.subscriptionId))
      .innerJoin(schema.client, eq(schema.client.id, schema.subscription.clientId))
      .innerJoin(schema.product, eq(schema.product.id, schema.subscription.productId));
  }

  private item(r: Awaited<ReturnType<InstallationsReadService['select']>>[number]): InstallationListItem {
    return {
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

  async list(query: Record<string, unknown>): Promise<{ items: InstallationListItem[]; nextCursor: string | null }> {
    const limit = parseLimit(query.limit);
    const cursor = parseCursor(query.cursor);
    const clientId = uuidFilter('clientId', query.clientId);
    const subscriptionId = uuidFilter('subscriptionId', query.subscriptionId);
    const productId = uuidFilter('productId', query.productId);
    const status = statusFilter(query.status);
    const i = schema.installation;
    const rows = await this.select()
      .where(
        and(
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

  async get(id: string): Promise<InstallationDetail> {
    const notFound = () => new DomainError('installation_not_found', 'Instalacija nije pronađena.', 404);
    if (!UUID.test(id)) throw notFound();
    const [row] = await this.select().where(eq(schema.installation.id, id));
    if (!row) throw notFound();
    const l = schema.license;
    const licenses = await this.db
      .select({ revision: l.revision, issuedAt: l.issuedAt, validUntil: l.validUntil, keyId: l.keyId, payload: l.payload })
      .from(l)
      .where(eq(l.installationId, id))
      .orderBy(desc(l.revision))
      .limit(DETAIL_LICENSES);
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
          issuedAt: x.issuedAt.toISOString(),
          validUntil: x.validUntil.toISOString(),
          keyId: x.keyId,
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
