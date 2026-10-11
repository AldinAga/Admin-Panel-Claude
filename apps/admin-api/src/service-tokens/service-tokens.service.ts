import { Inject, Injectable } from '@nestjs/common';
import { and, desc, eq, isNull } from 'drizzle-orm';
import { AuditService } from '../audit/audit.service';
import { DomainError } from '../common/errors';
import { parseLimit } from '../common/pagination';
import { asRecord, rejectUnknownFields, requiredText, unprocessable, UUID } from '../common/validation';
import { DB, Db, withTransaction } from '../db/database.module';
import * as schema from '../db/schema';
import { Actor } from '../operators/operators.service';
import { hashServiceToken, newServiceToken, SERVICE_TOKEN_ROLES, ServiceTokenRole } from './service-token.guard';

export interface ServiceTokenView {
  id: string;
  createdAt: string;
  productId: string;
  role: string;
  name: string;
  revokedAt: string | null;
}

type Row = typeof schema.serviceToken.$inferSelect;
const view = (r: Row): ServiceTokenView => ({
  id: r.id,
  createdAt: r.createdAt.toISOString(),
  productId: r.productId,
  role: r.role,
  name: r.name,
  revokedAt: r.revokedAt ? r.revokedAt.toISOString() : null,
});

const productNotFound = () => new DomainError('product_not_found', 'Proizvod nije pronađen.', 404);
const tokenNotFound = () => new DomainError('service_token_not_found', 'Servisni token nije pronađen.', 404);

@Injectable()
export class ServiceTokensService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly audit: AuditService,
  ) {}

  // The plaintext token is returned exactly once, here; only its SHA-256 is
  // stored, so nobody (including a database reader) can recover it later.
  async create(productId: string, body: unknown, actor: Actor): Promise<ServiceTokenView & { token: string }> {
    const b = asRecord(body);
    rejectUnknownFields(b, ['role', 'name']);
    if (typeof b.role !== 'string' || !SERVICE_TOKEN_ROLES.includes(b.role as ServiceTokenRole)) {
      throw unprocessable('Uloga mora biti "product_publisher" ili "hosted_service".');
    }
    const role = b.role as ServiceTokenRole;
    const name = requiredText('name', b.name, 100);
    if (!UUID.test(productId)) throw productNotFound();

    const token = newServiceToken();
    return withTransaction(this.db, async (tx) => {
      const [product] = await tx
        .select({ id: schema.product.id })
        .from(schema.product)
        .where(eq(schema.product.id, productId));
      if (!product) throw productNotFound();
      const [row] = await tx
        .insert(schema.serviceToken)
        .values({ productId, role, name, tokenHash: hashServiceToken(token) })
        .returning();
      await this.audit.record(tx, {
        actorType: 'operator',
        actorId: actor.id,
        action: 'service_token.create',
        entityType: 'service_token',
        entityId: row.id,
        before: null,
        // Never the token or its hash.
        after: { productId, role, name },
        ip: actor.ip,
      });
      return { ...view(row), token };
    });
  }

  // Newest first, bounded by the usual limit (no cursor: a product has a handful
  // of tokens). Explicit fields: the row also carries token_hash, which must
  // never leave the database.
  async list(
    productId: string,
    query: Record<string, unknown>,
  ): Promise<{ items: Array<{ id: string; role: string; name: string; createdAt: string; revokedAt: string | null }> }> {
    const limit = parseLimit(query.limit);
    if (!UUID.test(productId)) throw productNotFound();
    const [product] = await this.db
      .select({ id: schema.product.id })
      .from(schema.product)
      .where(eq(schema.product.id, productId));
    if (!product) throw productNotFound();
    const rows = await this.db
      .select({
        id: schema.serviceToken.id,
        role: schema.serviceToken.role,
        name: schema.serviceToken.name,
        createdAt: schema.serviceToken.createdAt,
        revokedAt: schema.serviceToken.revokedAt,
      })
      .from(schema.serviceToken)
      .where(eq(schema.serviceToken.productId, productId))
      .orderBy(desc(schema.serviceToken.createdAt), desc(schema.serviceToken.id))
      .limit(limit);
    return {
      items: rows.map((r) => ({
        id: r.id,
        role: r.role,
        name: r.name,
        createdAt: r.createdAt.toISOString(),
        revokedAt: r.revokedAt ? r.revokedAt.toISOString() : null,
      })),
    };
  }

  async revoke(productId: string, tokenId: string, actor: Actor): Promise<ServiceTokenView> {
    if (!UUID.test(productId) || !UUID.test(tokenId)) throw tokenNotFound();
    return withTransaction(this.db, async (tx) => {
      // The UPDATE is the guard: exactly one concurrent revoke can claim the
      // still-active row, and the product in the path must own the token.
      const [row] = await tx
        .update(schema.serviceToken)
        .set({ revokedAt: new Date() })
        .where(
          and(
            eq(schema.serviceToken.id, tokenId),
            eq(schema.serviceToken.productId, productId),
            isNull(schema.serviceToken.revokedAt),
          ),
        )
        .returning();
      if (!row) {
        const [existing] = await tx
          .select({ id: schema.serviceToken.id })
          .from(schema.serviceToken)
          .where(and(eq(schema.serviceToken.id, tokenId), eq(schema.serviceToken.productId, productId)));
        if (!existing) throw tokenNotFound();
        throw new DomainError('token_already_revoked', 'Servisni token je već opozvan.', 409);
      }
      await this.audit.record(tx, {
        actorType: 'operator',
        actorId: actor.id,
        action: 'service_token.revoke',
        entityType: 'service_token',
        entityId: row.id,
        before: { revokedAt: null },
        after: { revokedAt: row.revokedAt!.toISOString() },
        ip: actor.ip,
      });
      return view(row);
    });
  }
}
