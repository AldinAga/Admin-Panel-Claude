import { CanActivate, ExecutionContext, Inject, Injectable, SetMetadata, Type } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { createHash, randomBytes } from 'node:crypto';
import { eq } from 'drizzle-orm';
import type { Request } from 'express';
import { DomainError } from '../common/errors';
import { DB, Db } from '../db/database.module';
import * as schema from '../db/schema';

export const PRODUCT_FROM_TOKEN_METADATA = 'service-token:product-from-token';

// Marks a route that has no :productKey in its path and takes the product from
// request.serviceToken only. Without :productKey AND without this marker the
// guard fails closed, so a new route cannot silently skip the product check.
export const ProductFromToken = () => SetMetadata(PRODUCT_FROM_TOKEN_METADATA, true);

export type ServiceTokenRole = 'product_publisher' | 'hosted_service';
export const SERVICE_TOKEN_ROLES: readonly ServiceTokenRole[] = ['product_publisher', 'hosted_service'];

export interface AuthenticatedServiceToken {
  id: string;
  name: string;
  productId: string;
  role: ServiceTokenRole;
}
export type ServiceTokenRequest = Request & { serviceToken?: AuthenticatedServiceToken };

// pk_ + 32 random bytes as base64url (43 chars) = 46 characters.
export const TOKEN_PATTERN = /^pk_[A-Za-z0-9_-]{43}$/;
const BEARER = /^Bearer (pk_[A-Za-z0-9_-]{43})$/;

export const newServiceToken = (): string => `pk_${randomBytes(32).toString('base64url')}`;
export const hashServiceToken = (token: string): Buffer => createHash('sha256').update(token).digest();

const tokenInvalid = () => new DomainError('token_invalid', 'Servisni token nije važeći.', 401);

const guards = new Map<ServiceTokenRole, Type<CanActivate>>();

// Guard factory: @UseGuards(ServiceTokenGuard('product_publisher')). One class
// per role, cached, so the route scan can recognise the guard by its static
// `serviceTokenRole` marker.
//
// The token is looked up by the SHA-256 of the full string against a unique
// index, so the secret is never compared in application code (no timing leak)
// and the database never stores anything that works as a credential.
// Order: unknown/revoked (401) -> role (403) -> product (403).
export function ServiceTokenGuard(role: ServiceTokenRole): Type<CanActivate> {
  const existing = guards.get(role);
  if (existing) return existing;

  @Injectable()
  class ServiceTokenRoleGuard implements CanActivate {
    static readonly serviceTokenRole = role;
    constructor(
      @Inject(DB) private readonly db: Db,
      private readonly reflector: Reflector,
    ) {}

    async canActivate(context: ExecutionContext): Promise<boolean> {
      const req = context.switchToHttp().getRequest<ServiceTokenRequest>();
      const match = BEARER.exec(req.headers.authorization ?? '');
      if (!match) throw tokenInvalid();

      const [row] = await this.db
        .select({
          id: schema.serviceToken.id,
          name: schema.serviceToken.name,
          productId: schema.serviceToken.productId,
          role: schema.serviceToken.role,
          revokedAt: schema.serviceToken.revokedAt,
          productKey: schema.product.key,
        })
        .from(schema.serviceToken)
        .innerJoin(schema.product, eq(schema.product.id, schema.serviceToken.productId))
        .where(eq(schema.serviceToken.tokenHash, hashServiceToken(match[1])));
      if (!row || row.revokedAt !== null) throw tokenInvalid();

      if (row.role !== role) {
        throw new DomainError('forbidden_role', 'Ovaj token nema ulogu potrebnu za ovu radnju.', 403);
      }
      // A token belongs to exactly one product; the URL must not widen that.
      // A route without :productKey must say so with @ProductFromToken(); an
      // unmarked one is refused rather than left without a product check.
      const requested = (req.params as Record<string, string | undefined> | undefined)?.productKey;
      const fromToken = this.reflector.get<boolean | undefined>(PRODUCT_FROM_TOKEN_METADATA, context.getHandler()) === true;
      if (requested === undefined ? !fromToken : requested !== row.productKey) {
        throw new DomainError('forbidden_product', 'Ovaj token ne važi za traženi proizvod.', 403);
      }

      req.serviceToken = { id: row.id, name: row.name, productId: row.productId, role };
      return true;
    }
  }

  guards.set(role, ServiceTokenRoleGuard);
  return ServiceTokenRoleGuard;
}
