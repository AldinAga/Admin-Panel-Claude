import { Inject, Injectable } from '@nestjs/common';
import { and, desc, eq, SQL, sql } from 'drizzle-orm';
import { AuditService } from '../audit/audit.service';
import { DomainError, productArchived } from '../common/errors';
import { afterCursor, parseCursor, parseLimit, single, toPage } from '../common/pagination';
import { asRecord, rejectUnknownFields, unprocessable, UUID } from '../common/validation';
import { DB, Db, Tx, withTransaction } from '../db/database.module';
import * as schema from '../db/schema';
import type { InstallationRow } from '../installation-api/installation-auth.guard';
import type { Actor } from '../operators/operators.service';
import { isSemver, validateManifest } from '../products/manifest';
import type { AuthenticatedServiceToken } from '../service-tokens/service-token.guard';
import { TargetResolver } from './target-resolver';
import { assertWindow } from './window';

// Wire contract of phase 3 (plan, "Wire contract").
export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

export interface ReleaseArtifact {
  name: string;
  ref: string;
  digest: string;
}

export interface TargetView {
  version: string;
  channel: string;
  artifacts: ReleaseArtifact[];
  protocolMin: number;
  protocolMax: number;
  notes: string;
}

export interface ReleaseItem {
  id: string;
  productId: string;
  productKey: string;
  version: string;
  channel: string;
  artifacts: ReleaseArtifact[];
  protocolMin: number;
  protocolMax: number;
  notes: string;
  publishedAt: string;
}

export interface ReleaseTargetItem {
  id: string;
  productId: string;
  productKey: string;
  installationId: string | null;
  installationName: string | null;
  channel: string | null;
  releaseId: string;
  version: string;
  windowStart: string | null;
  windowEnd: string | null;
  windowTz: string;
  updatedAt: string;
}

export interface SetTargetResult {
  target: ReleaseTargetItem;
  protocolUnknown: number;
}

export interface PublishedRelease {
  id: string;
  version: string;
  channel: string;
  publishedAt: string;
}

export interface ChannelResult {
  id: string;
  releaseChannel: string;
}

export interface InstallationTargetResponse {
  releaseChannel: string;
  target: TargetView | null;
}

const CHANNELS: readonly string[] = ['stable', 'beta'];
const DEFAULT_TZ = 'Europe/Belgrade';
// Same ceiling as the heartbeat's protocolVersion; also keeps the int4 columns from overflowing into a 500.
const PROTOCOL_CEILING = 1_000_000;
const MAX_ARTIFACTS = 20;
const MAX_NOTES = 10_000;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const PUBLISH_FIELDS = ['version', 'channel', 'artifacts', 'protocolMin', 'protocolMax', 'manifest', 'notes'];
const ARTIFACT_FIELDS = ['name', 'ref', 'digest'];
const TARGET_FIELDS = ['releaseId', 'installationId', 'channel', 'windowStart', 'windowEnd', 'windowTz'];

const isProtocol = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 1 && (v as number) <= PROTOCOL_CEILING;
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const badQuery = (message: string) => new DomainError('validation_error', message, 400);
const releaseNotFound = () => new DomainError('release_not_found', 'Izdanje nije pronađeno.', 404);
const installationNotFound = () => new DomainError('installation_not_found', 'Instalacija nije pronađena.', 404);
const targetNotFound = () => new DomainError('release_target_not_found', 'Ciljna verzija nije pronađena.', 404);

interface ParsedRelease {
  version: string;
  channel: string;
  artifacts: ReleaseArtifact[];
  protocolMin: number;
  protocolMax: number;
  manifest: unknown;
  notes: string;
}

// Collects every problem, as manifests do: CI should not need one round trip per mistake.
function parseRelease(body: unknown): { release: ParsedRelease; problems: string[] } {
  const b = asRecord(body);
  rejectUnknownFields(b, PUBLISH_FIELDS);
  const problems: string[] = [];
  if (typeof b.version !== 'string' || !isSemver(b.version)) problems.push('Verzija mora biti oblika x.y.z.');
  if (typeof b.channel !== 'string' || !CHANNELS.includes(b.channel)) problems.push('Kanal mora biti "stable" ili "beta".');
  if (!Array.isArray(b.artifacts) || b.artifacts.length < 1 || b.artifacts.length > MAX_ARTIFACTS) {
    problems.push(`Izdanje mora imati od 1 do ${MAX_ARTIFACTS} artefakata.`);
  } else {
    b.artifacts.forEach((a, n) => {
      const where = `Artefakt ${n + 1}`;
      if (!isRecord(a)) return problems.push(`${where} nije objekat.`);
      const extra = Object.keys(a).find((k) => !ARTIFACT_FIELDS.includes(k));
      if (extra !== undefined) problems.push(`${where}: nepoznato polje ${extra}.`);
      if (typeof a.name !== 'string' || a.name.trim() === '' || a.name.length > 64) problems.push(`${where}: naziv je obavezan (najviše 64 karaktera).`);
      if (typeof a.ref !== 'string' || a.ref.trim() === '' || a.ref.length > 500) problems.push(`${where}: ref je obavezan (najviše 500 karaktera).`);
      if (typeof a.digest !== 'string' || !DIGEST.test(a.digest)) problems.push(`${where}: digest mora biti sha256: i 64 heksadecimalna znaka.`);
    });
  }
  if (!isProtocol(b.protocolMin) || !isProtocol(b.protocolMax)) {
    problems.push(`protocolMin i protocolMax moraju biti celi brojevi od 1 do ${PROTOCOL_CEILING}.`);
  } else if ((b.protocolMin as number) > (b.protocolMax as number)) {
    problems.push('protocolMin ne sme biti veći od protocolMax.');
  }
  if (b.notes !== undefined && (typeof b.notes !== 'string' || b.notes.length > MAX_NOTES)) {
    problems.push(`Beleške mogu imati najviše ${MAX_NOTES} karaktera.`);
  }
  return {
    release: {
      version: b.version as string,
      channel: b.channel as string,
      // Only read when problems is empty, i.e. every artifact passed the checks above.
      artifacts: (Array.isArray(b.artifacts) ? (b.artifacts as Record<string, string>[]) : []).map((a) => ({ name: a.name, ref: a.ref, digest: a.digest })),
      protocolMin: b.protocolMin as number,
      protocolMax: b.protocolMax as number,
      manifest: b.manifest,
      notes: typeof b.notes === 'string' ? b.notes : '',
    },
    problems,
  };
}

const invalidRelease = (problems: string[]) => unprocessable(`Izdanje nije ispravno: ${problems.join(' ')}`);

function uuidFilter(name: string, raw: unknown): string | undefined {
  const v = single(name, raw);
  if (v !== undefined && !UUID.test(v)) throw badQuery(`Parametar "${name}" mora biti ispravan identifikator.`);
  return v;
}

// Window bounds: absent and null both mean "no window"; anything else is checked by assertWindow.
function windowBound(v: unknown): string | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== 'string') throw new DomainError('window_invalid', 'Početak i kraj prozora moraju biti u obliku HH:MM.', 422);
  return v;
}

@Injectable()
export class ReleasesService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly audit: AuditService,
    private readonly resolver: TargetResolver,
  ) {}

  async listReleases(query: Record<string, unknown>): Promise<Page<ReleaseItem>> {
    const productId = uuidFilter('productId', query.productId);
    const channel = single('channel', query.channel);
    if (channel !== undefined && !CHANNELS.includes(channel)) throw badQuery('Kanal mora biti "stable" ili "beta".');
    const limit = parseLimit(query.limit);
    const r = schema.release;
    const rows = await this.db
      .select({
        id: r.id,
        productId: r.productId,
        productKey: schema.product.key,
        version: r.version,
        channel: r.channel,
        artifacts: r.artifacts,
        protocolMin: r.protocolMin,
        protocolMax: r.protocolMax,
        notes: r.notes,
        createdAt: r.createdAt,
        ts: sql<string>`${r.createdAt}::text`,
      })
      .from(r)
      .innerJoin(schema.product, eq(schema.product.id, r.productId))
      .where(
        and(
          productId ? eq(r.productId, productId) : undefined,
          channel ? eq(r.channel, channel) : undefined,
          afterCursor(r.createdAt, r.id, parseCursor(query.cursor)),
        ),
      )
      .orderBy(desc(r.createdAt), desc(r.id))
      .limit(limit + 1);
    return toPage(
      rows.map(({ ts, createdAt, artifacts, ...rest }) => ({
        item: { ...rest, artifacts: artifacts as ReleaseArtifact[], publishedAt: createdAt.toISOString() },
        ts,
        id: rest.id,
      })),
      limit,
    );
  }

  async listTargets(query: Record<string, unknown>): Promise<{ items: ReleaseTargetItem[] }> {
    const productId = uuidFilter('productId', query.productId);
    return { items: await this.targetItems(this.db, productId ? eq(schema.releaseTarget.productId, productId) : undefined) };
  }

  async setTarget(body: unknown, actor: Actor): Promise<SetTargetResult> {
    const b = asRecord(body);
    rejectUnknownFields(b, TARGET_FIELDS);
    if (typeof b.releaseId !== 'string') throw unprocessable('Polje "releaseId" je obavezno.');
    const hasInstallation = b.installationId !== undefined && b.installationId !== null;
    const hasChannel = b.channel !== undefined && b.channel !== null;
    if (hasInstallation === hasChannel) throw unprocessable('Navedite tačno jedno: instalaciju ili kanal.');
    if (hasInstallation && typeof b.installationId !== 'string') throw unprocessable('Polje "installationId" nije ispravno.');
    if (hasChannel && (typeof b.channel !== 'string' || !CHANNELS.includes(b.channel))) {
      throw unprocessable('Kanal mora biti "stable" ili "beta".');
    }
    const installationId = hasInstallation ? (b.installationId as string) : null;
    const channel = hasChannel ? (b.channel as string) : null;
    const windowStart = windowBound(b.windowStart);
    const windowEnd = windowBound(b.windowEnd);
    if (b.windowTz !== undefined && b.windowTz !== null && (typeof b.windowTz !== 'string' || b.windowTz.length > 64)) {
      throw new DomainError('window_invalid', 'Vremenska zona nije ispravna.', 422);
    }
    const windowTz = typeof b.windowTz === 'string' ? b.windowTz : DEFAULT_TZ;
    assertWindow(windowStart, windowEnd, windowTz);
    // A malformed id cannot exist; answering 404 here keeps it from reaching Postgres as a 500.
    if (!UUID.test(b.releaseId)) throw releaseNotFound();
    if (installationId !== null && !UUID.test(installationId)) throw installationNotFound();

    return withTransaction(this.db, async (tx) => {
      const [rel] = await tx
        .select({ id: schema.release.id, productId: schema.release.productId, min: schema.release.protocolMin, max: schema.release.protocolMax })
        .from(schema.release)
        .where(eq(schema.release.id, b.releaseId as string));
      if (!rel) throw releaseNotFound();

      // Lock the scope first, so two setters of one scope run one after the other:
      // the protocol check, the before-image and the upsert all see the same state.
      let protocolUnknown: number;
      if (installationId !== null) {
        const [inst] = await tx
          .select({ productId: schema.subscription.productId, protocolVersion: schema.installation.protocolVersion })
          .from(schema.installation)
          .innerJoin(schema.subscription, eq(schema.subscription.id, schema.installation.subscriptionId))
          .where(eq(schema.installation.id, installationId))
          .for('no key update', { of: schema.installation });
        if (!inst) throw installationNotFound();
        if (inst.productId !== rel.productId) {
          throw unprocessable('Izdanje pripada drugom proizvodu od instalacije.', 'product_mismatch');
        }
        // Ruling 3: a known incompatible protocol is refused; unknown is allowed and reported.
        if (inst.protocolVersion !== null && (inst.protocolVersion < rel.min || inst.protocolVersion > rel.max)) {
          throw new DomainError(
            'protocol_incompatible',
            `Instalacija koristi protokol ${inst.protocolVersion}, a izdanje podržava ${rel.min}–${rel.max}.`,
            409,
          );
        }
        protocolUnknown = inst.protocolVersion === null ? 1 : 0;
      } else {
        await tx.select({ id: schema.product.id }).from(schema.product).where(eq(schema.product.id, rel.productId)).for('no key update');
        // D6: every active member of the channel must be compatible, or the target is refused.
        const { rows } = await tx.execute<{ bad: number; unknown: number }>(sql`
          SELECT count(*) FILTER (WHERE i.protocol_version NOT BETWEEN ${rel.min} AND ${rel.max})::int AS bad,
                 count(*) FILTER (WHERE i.protocol_version IS NULL)::int AS unknown
          FROM installation i JOIN subscription s ON s.id = i.subscription_id
          WHERE s.product_id = ${rel.productId} AND i.status = 'active' AND i.release_channel = ${channel}`);
        if (rows[0].bad > 0) {
          throw new DomainError(
            'protocol_incompatible',
            `Broj instalacija na ovom kanalu sa nepodržanim protokolom: ${rows[0].bad}. Izdanje podržava protokol ${rel.min}–${rel.max}.`,
            409,
          );
        }
        protocolUnknown = rows[0].unknown;
      }

      const rt = schema.releaseTarget;
      const scope = installationId !== null ? eq(rt.installationId, installationId) : and(eq(rt.productId, rel.productId), eq(rt.channel, channel!));
      const [before] = await this.targetItems(tx, scope);
      // The predicate must match the partial unique index, or Postgres finds no arbiter.
      const arbiter = installationId !== null ? sql`(installation_id) WHERE installation_id IS NOT NULL` : sql`(product_id, channel) WHERE channel IS NOT NULL`;
      const { rows: upserted } = await tx.execute<{ id: string }>(sql`
        INSERT INTO release_target (product_id, installation_id, channel, release_id, window_start, window_end, window_tz, created_by)
        VALUES (${rel.productId}, ${installationId}, ${channel}, ${rel.id}, ${windowStart}, ${windowEnd}, ${windowTz}, ${actor.id})
        ON CONFLICT ${arbiter} DO UPDATE SET
          release_id = excluded.release_id, window_start = excluded.window_start, window_end = excluded.window_end,
          window_tz = excluded.window_tz, updated_at = now()
        RETURNING id`);
      const [after] = await this.targetItems(tx, eq(rt.id, upserted[0].id));
      await this.audit.record(tx, {
        actorType: 'operator',
        actorId: actor.id,
        action: 'release_target.set',
        entityType: 'release_target',
        entityId: after.id,
        before: before ?? null,
        after,
        ip: actor.ip,
      });
      return { target: after, protocolUnknown };
    });
  }

  async clearTarget(id: string, actor: Actor): Promise<void> {
    if (!UUID.test(id)) throw targetNotFound();
    await withTransaction(this.db, async (tx) => {
      const rt = schema.releaseTarget;
      const locked = await tx.select({ id: rt.id }).from(rt).where(eq(rt.id, id)).for('update');
      if (locked.length === 0) throw targetNotFound();
      const [before] = await this.targetItems(tx, eq(rt.id, id));
      await tx.delete(rt).where(eq(rt.id, id));
      await this.audit.record(tx, {
        actorType: 'operator',
        actorId: actor.id,
        action: 'release_target.clear',
        entityType: 'release_target',
        entityId: id,
        before,
        after: null,
        ip: actor.ip,
      });
    });
  }

  // D4: the operator is the only writer of release_channel.
  async setChannel(installationId: string, body: unknown, actor: Actor): Promise<ChannelResult> {
    const b = asRecord(body);
    rejectUnknownFields(b, ['channel']);
    if (typeof b.channel !== 'string' || !CHANNELS.includes(b.channel)) throw unprocessable('Kanal mora biti "stable" ili "beta".');
    const channel = b.channel;
    if (!UUID.test(installationId)) throw installationNotFound();
    return withTransaction(this.db, async (tx) => {
      const i = schema.installation;
      // Lock order, same as the channel setTarget: product row first, then the installation row.
      // Without the product lock a switch and a target change can each pass their check against
      // the other's old state and commit an incompatible pair.
      const [owner] = await tx
        .select({ productId: schema.subscription.productId })
        .from(i)
        .innerJoin(schema.subscription, eq(schema.subscription.id, i.subscriptionId))
        .where(eq(i.id, installationId));
      if (!owner) throw installationNotFound();
      await tx.select({ id: schema.product.id }).from(schema.product).where(eq(schema.product.id, owner.productId)).for('no key update');
      const [row] = await tx
        .select({ releaseChannel: i.releaseChannel, kind: i.kind, status: i.status, protocolVersion: i.protocolVersion, productId: schema.subscription.productId })
        .from(i)
        .innerJoin(schema.subscription, eq(schema.subscription.id, i.subscriptionId))
        .where(eq(i.id, installationId))
        .for('no key update', { of: i });
      if (!row) throw installationNotFound();
      if (row.kind !== 'on_prem' || row.status !== 'active') {
        throw unprocessable('Kanal se menja samo aktivnoj instalaciji na sopstvenom serveru.', 'installation_not_eligible');
      }
      // D6 for a channel switch: the channel's target must fit the protocol this installation reports.
      const rt = schema.releaseTarget;
      const [t] = await tx
        .select({ min: schema.release.protocolMin, max: schema.release.protocolMax })
        .from(rt)
        .innerJoin(schema.release, eq(schema.release.id, rt.releaseId))
        .where(and(eq(rt.productId, row.productId), eq(rt.channel, channel)));
      if (t && row.protocolVersion !== null && (row.protocolVersion < t.min || row.protocolVersion > t.max)) {
        throw new DomainError(
          'protocol_incompatible',
          `Instalacija koristi protokol ${row.protocolVersion}, a cilj kanala podržava ${t.min}–${t.max}.`,
          409,
        );
      }
      await tx.update(i).set({ releaseChannel: channel }).where(eq(i.id, installationId));
      await this.audit.record(tx, {
        actorType: 'operator',
        actorId: actor.id,
        action: 'installation.channel',
        entityType: 'installation',
        entityId: installationId,
        before: { releaseChannel: row.releaseChannel },
        after: { releaseChannel: channel },
        ip: actor.ip,
      });
      return { id: installationId, releaseChannel: channel };
    });
  }

  async publish(body: unknown, token: AuthenticatedServiceToken, ip?: string): Promise<PublishedRelease> {
    const { release, problems } = parseRelease(body);
    if (problems.length > 0) throw invalidRelease(problems);

    return withTransaction(this.db, async (tx) => {
      // Same lock and archive rule as a manifest publish (manifests.service.ts).
      const [product] = await tx
        .select({ id: schema.product.id, status: schema.product.status, defaultExpiryMode: schema.product.defaultExpiryMode })
        .from(schema.product)
        .where(eq(schema.product.id, token.productId))
        .for('no key update');
      if (!product) throw new DomainError('product_not_found', 'Proizvod nije pronađen.', 404);
      if (product.status !== 'active') throw productArchived();

      let manifest: unknown = null;
      if (release.manifest !== undefined && release.manifest !== null) {
        const checked = validateManifest(release.manifest, product);
        if (!checked.ok) throw invalidRelease(checked.problems);
        manifest = checked.manifest;
      }

      // The insert is the claim on the version: a repeat inserts nothing and is refused.
      const [stored] = await tx
        .insert(schema.release)
        .values({
          productId: product.id,
          version: release.version,
          channel: release.channel,
          artifacts: release.artifacts,
          protocolMin: release.protocolMin,
          protocolMax: release.protocolMax,
          manifest,
          notes: release.notes,
          publishedBy: token.id,
        })
        .onConflictDoNothing({ target: [schema.release.productId, schema.release.version] })
        .returning({ id: schema.release.id, createdAt: schema.release.createdAt });
      if (!stored) {
        throw new DomainError('release_exists', `Izdanje verzije "${release.version}" je već objavljeno.`, 409);
      }

      await this.audit.record(tx, {
        actorType: 'service',
        actorId: token.id,
        action: 'release.publish',
        entityType: 'release',
        entityId: stored.id,
        before: null,
        after: {
          version: release.version,
          channel: release.channel,
          artifacts: release.artifacts,
          protocolMin: release.protocolMin,
          protocolMax: release.protocolMax,
        },
        ip,
      });
      return { id: stored.id, version: release.version, channel: release.channel, publishedAt: stored.createdAt.toISOString() };
    });
  }

  async targetFor(installation: InstallationRow): Promise<InstallationTargetResponse> {
    return { releaseChannel: installation.releaseChannel, target: await this.resolver.resolve(installation) };
  }

  private async targetItems(db: Db | Tx, where: SQL | undefined): Promise<ReleaseTargetItem[]> {
    const t = schema.releaseTarget;
    const rows = await db
      .select({
        id: t.id,
        productId: t.productId,
        productKey: schema.product.key,
        installationId: t.installationId,
        installationName: schema.installation.name,
        channel: t.channel,
        releaseId: t.releaseId,
        version: schema.release.version,
        windowStart: t.windowStart,
        windowEnd: t.windowEnd,
        windowTz: t.windowTz,
        updatedAt: t.updatedAt,
      })
      .from(t)
      .innerJoin(schema.release, eq(schema.release.id, t.releaseId))
      .innerJoin(schema.product, eq(schema.product.id, t.productId))
      .leftJoin(schema.installation, eq(schema.installation.id, t.installationId))
      .where(where)
      .orderBy(desc(t.updatedAt), desc(t.id));
    return rows.map((r) => ({ ...r, updatedAt: r.updatedAt.toISOString() }));
  }
}
