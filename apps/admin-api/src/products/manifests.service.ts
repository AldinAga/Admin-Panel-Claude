import { Inject, Injectable } from '@nestjs/common';
import { and, eq, notInArray, sql } from 'drizzle-orm';
import { AuditService } from '../audit/audit.service';
import { DomainError, productArchived } from '../common/errors';
import { unprocessable } from '../common/validation';
import { DB, Db, withTransaction } from '../db/database.module';
import * as schema from '../db/schema';
import { AuthenticatedServiceToken } from '../service-tokens/service-token.guard';
import { compareVersions, isSemver, validateManifest } from './manifest';

export const MAX_MODULES = 500;
export const MAX_LIMIT_TYPES = 200;

export interface PublishResult {
  version: string;
  moduleCount: number;
  limitTypeCount: number;
  deprecatedModules: string[];
  deprecatedLimitTypes: string[];
}

@Injectable()
export class ManifestsService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly audit: AuditService,
  ) {}

  async publish(body: unknown, token: AuthenticatedServiceToken, ip?: string): Promise<PublishResult> {
    // Cheap bound before any per-item work, so a huge body cannot make
    // validation (and the problem list it builds) expensive.
    const raw = (typeof body === 'object' && body !== null ? body : {}) as { modules?: unknown; limit_types?: unknown };
    if (
      (Array.isArray(raw.modules) && raw.modules.length > MAX_MODULES) ||
      (Array.isArray(raw.limit_types) && raw.limit_types.length > MAX_LIMIT_TYPES)
    ) {
      throw unprocessable(
        `Manifest je prevelik (najviše ${MAX_MODULES} modula i ${MAX_LIMIT_TYPES} tipova limita).`,
        'manifest_too_large',
      );
    }

    return withTransaction(this.db, async (tx) => {
      // Serialises publishes for one product so two different versions cannot
      // interleave their module syncs. NO KEY UPDATE rather than UPDATE: it
      // still excludes every other writer of this row, but does not block the
      // KEY SHARE that foreign keys to the product (plans, subscriptions,
      // installations being created) take, so a publish does not stall them.
      const [product] = await tx
        .select({ id: schema.product.id, status: schema.product.status, defaultExpiryMode: schema.product.defaultExpiryMode })
        .from(schema.product)
        .where(eq(schema.product.id, token.productId))
        .for('no key update');
      if (!product) throw new DomainError('product_not_found', 'Proizvod nije pronađen.', 404);
      if (product.status !== 'active') throw productArchived();

      const result = validateManifest(body, { defaultExpiryMode: product.defaultExpiryMode });
      if (!result.ok) {
        throw new DomainError('manifest_invalid', `Manifest nije ispravan: ${result.problems.join(' ')}`, 422);
      }
      const { manifest } = result;

      // Strictly newer than everything published for this product (Ruling R19):
      // an old CI job re-run must not apply an old manifest and deprecate the
      // modules a newer one introduced. Compared against the HIGHEST version,
      // numerically, under the product lock taken above. Rows whose version is
      // not x.y.z predate the rule and are ignored. The exact repeat keeps its
      // own, more specific answer.
      const published = await tx
        .select({ version: schema.productManifest.version })
        .from(schema.productManifest)
        .where(eq(schema.productManifest.productId, product.id));
      if (published.some((p) => p.version === manifest.version)) {
        throw new DomainError(
          'manifest_version_exists',
          `Manifest verzije "${manifest.version}" je već objavljen. Povećajte verziju.`,
          409,
        );
      }
      const newest = published.map((p) => p.version).filter(isSemver).sort(compareVersions).pop();
      if (newest !== undefined && compareVersions(manifest.version, newest) <= 0) {
        throw new DomainError(
          'manifest_version_not_newer',
          `Verzija manifesta "${manifest.version}" nije novija od poslednje objavljene "${newest}". Povećajte verziju.`,
          409,
        );
      }

      // The insert is the claim on the version: a repeat inserts nothing and is
      // refused, rather than being checked first and written second.
      const [stored] = await tx
        .insert(schema.productManifest)
        .values({ productId: product.id, version: manifest.version, content: manifest })
        .onConflictDoNothing({ target: [schema.productManifest.productId, schema.productManifest.version] })
        .returning({ id: schema.productManifest.id });
      if (!stored) {
        throw new DomainError(
          'manifest_version_exists',
          `Manifest verzije "${manifest.version}" je već objavljen. Povećajte verziju.`,
          409,
        );
      }

      // Revived modules (deprecated, then back in the manifest) come back live.
      if (manifest.modules.length > 0) {
        await tx
          .insert(schema.productModule)
          .values(
            manifest.modules.map((m) => ({
              productId: product.id,
              key: m.key,
              name: m.name,
              dependsOn: m.depends_on,
              core: m.core,
              remoteToggle: m.remote_toggle,
              requiredByProfile: m.required_by_profile,
              deprecated: false,
            })),
          )
          .onConflictDoUpdate({
            target: [schema.productModule.productId, schema.productModule.key],
            set: {
              name: sql`excluded.name`,
              dependsOn: sql`excluded.depends_on`,
              core: sql`excluded.core`,
              remoteToggle: sql`excluded.remote_toggle`,
              requiredByProfile: sql`excluded.required_by_profile`,
              deprecated: false,
            },
          });
      }
      // Omitted modules are retired, never deleted: licenses and plans still reference their keys.
      const moduleKeys = manifest.modules.map((m) => m.key);
      const retiredModules = await tx
        .update(schema.productModule)
        .set({ deprecated: true })
        .where(
          and(
            eq(schema.productModule.productId, product.id),
            eq(schema.productModule.deprecated, false),
            moduleKeys.length > 0 ? notInArray(schema.productModule.key, moduleKeys) : undefined,
          ),
        )
        .returning({ key: schema.productModule.key });

      if (manifest.limit_types.length > 0) {
        await tx
          .insert(schema.productLimitType)
          .values(
            manifest.limit_types.map((l) => ({
              productId: product.id,
              key: l.key,
              name: l.name,
              unit: l.unit,
              deprecated: false,
            })),
          )
          .onConflictDoUpdate({
            target: [schema.productLimitType.productId, schema.productLimitType.key],
            set: { name: sql`excluded.name`, unit: sql`excluded.unit`, deprecated: false },
          });
      }
      const limitKeys = manifest.limit_types.map((l) => l.key);
      const retiredLimits = await tx
        .update(schema.productLimitType)
        .set({ deprecated: true })
        .where(
          and(
            eq(schema.productLimitType.productId, product.id),
            eq(schema.productLimitType.deprecated, false),
            limitKeys.length > 0 ? notInArray(schema.productLimitType.key, limitKeys) : undefined,
          ),
        )
        .returning({ key: schema.productLimitType.key });

      await this.audit.record(tx, {
        actorType: 'service',
        actorId: token.id,
        action: 'product_manifest.publish',
        entityType: 'product_manifest',
        entityId: stored.id,
        before: null,
        after: {
          version: manifest.version,
          moduleCount: manifest.modules.length,
          limitTypeCount: manifest.limit_types.length,
        },
        ip,
      });

      return {
        version: manifest.version,
        moduleCount: manifest.modules.length,
        limitTypeCount: manifest.limit_types.length,
        deprecatedModules: retiredModules.map((r) => r.key).sort(),
        deprecatedLimitTypes: retiredLimits.map((r) => r.key).sort(),
      };
    });
  }
}
