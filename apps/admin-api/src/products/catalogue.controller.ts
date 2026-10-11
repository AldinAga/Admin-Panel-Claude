import { Controller, Get, Inject, Injectable, Param, UseGuards } from '@nestjs/common';
import { asc, desc, eq } from 'drizzle-orm';
import { DomainError } from '../common/errors';
import { UUID } from '../common/validation';
import { DB, Db } from '../db/database.module';
import * as schema from '../db/schema';
import { OperatorAuthGuard } from '../operators/operator-auth.guard';
import { RequirePermission } from '../operators/permissions';

const MAX_MANIFESTS = 20;

@Injectable()
export class CatalogueService {
  constructor(@Inject(DB) private readonly db: Db) {}

  async get(productId: string) {
    const notFound = () => new DomainError('product_not_found', 'Proizvod nije pronađen.', 404);
    if (!UUID.test(productId)) throw notFound();
    const [product] = await this.db
      .select({ id: schema.product.id })
      .from(schema.product)
      .where(eq(schema.product.id, productId));
    if (!product) throw notFound();

    const [modules, limitTypes, manifests] = await Promise.all([
      this.db
        .select()
        .from(schema.productModule)
        .where(eq(schema.productModule.productId, productId))
        .orderBy(asc(schema.productModule.key)),
      this.db
        .select()
        .from(schema.productLimitType)
        .where(eq(schema.productLimitType.productId, productId))
        .orderBy(asc(schema.productLimitType.key)),
      // Content is fetched with the newest 20 only: it is needed for the
      // latest entry's descriptions, and older manifests never contribute.
      this.db
        .select()
        .from(schema.productManifest)
        .where(eq(schema.productManifest.productId, productId))
        .orderBy(desc(schema.productManifest.createdAt), desc(schema.productManifest.id))
        .limit(MAX_MANIFESTS),
    ]);

    // product_module has no description column; it lives only in the manifest
    // JSON. A module dropped by the newest manifest keeps null rather than a
    // stale text from an older release.
    const descriptions = new Map<string, string>();
    const latest = manifests[0]?.content as { modules?: Array<{ key?: unknown; description?: unknown }> } | undefined;
    for (const m of latest?.modules ?? []) {
      if (typeof m.key === 'string' && typeof m.description === 'string') descriptions.set(m.key, m.description);
    }

    return {
      modules: modules.map((m) => ({
        key: m.key,
        name: m.name,
        description: descriptions.get(m.key) ?? null,
        dependsOn: m.dependsOn,
        core: m.core,
        remoteToggle: m.remoteToggle,
        requiredByProfile: m.requiredByProfile,
        deprecated: m.deprecated,
      })),
      limitTypes: limitTypes.map((l) => ({ key: l.key, name: l.name, unit: l.unit, deprecated: l.deprecated })),
      manifests: manifests.map((m) => ({ version: m.version, publishedAt: m.createdAt.toISOString() })),
    };
  }
}

// Every route must declare @RequirePermission (the central route scan checks).
@Controller('admin/v1/products/:id/catalogue')
@UseGuards(OperatorAuthGuard)
export class CatalogueController {
  constructor(private readonly catalogue: CatalogueService) {}

  @Get()
  @RequirePermission('product.read')
  get(@Param('id') id: string) {
    return this.catalogue.get(id);
  }
}
