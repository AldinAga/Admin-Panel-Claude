import { Controller, Get, Inject, Query, UseGuards } from '@nestjs/common';
import { and, desc, eq } from 'drizzle-orm';
import { DomainError } from '../common/errors';
import { DB, Db } from '../db/database.module';
import * as schema from '../db/schema';
import { OperatorAuthGuard } from '../operators/operator-auth.guard';
import { RequirePermission } from '../operators/permissions';

export const DEFAULT_LIMIT = 50;
export const MAX_LIMIT = 200;

const invalid = (message: string) => new DomainError('validation_error', message, 400);

function single(name: string, v: unknown): string | undefined {
  if (v === undefined) return undefined;
  // ?a=1&a=2 arrives as an array; refuse rather than silently pick one.
  if (typeof v !== 'string' || v === '') throw invalid(`Parametar "${name}" nije ispravan.`);
  return v;
}

@Controller('admin/v1/audit')
@UseGuards(OperatorAuthGuard)
export class AuditController {
  constructor(@Inject(DB) private readonly db: Db) {}

  @Get()
  @RequirePermission('audit.read')
  async list(@Query() query: Record<string, unknown>) {
    const entityType = single('entityType', query.entityType);
    const entityId = single('entityId', query.entityId);
    const rawLimit = single('limit', query.limit);
    if (entityId !== undefined && entityType === undefined) {
      // Entity ids are only unique within a type; an id alone would mix entities.
      throw invalid('Uz entityId je obavezan i entityType.');
    }
    let limit = DEFAULT_LIMIT;
    if (rawLimit !== undefined) {
      if (!/^\d+$/.test(rawLimit) || Number(rawLimit) < 1) throw invalid('Limit mora biti ceo broj veći od nule.');
      // Over-large requests are clamped, not rejected: asking for more than
      // the cap is a harmless request for "as much as you will give me".
      limit = Math.min(Number(rawLimit), MAX_LIMIT);
    }

    const filters = [];
    if (entityType !== undefined) filters.push(eq(schema.auditEvent.entityType, entityType));
    if (entityId !== undefined) filters.push(eq(schema.auditEvent.entityId, entityId));

    const rows = await this.db
      .select()
      .from(schema.auditEvent)
      .where(filters.length ? and(...filters) : undefined)
      // id as tiebreaker: events of one transaction share created_at.
      .orderBy(desc(schema.auditEvent.createdAt), desc(schema.auditEvent.id))
      .limit(limit);

    return {
      items: rows.map((r) => ({
        id: r.id,
        createdAt: r.createdAt.toISOString(),
        actorType: r.actorType,
        actorId: r.actorId,
        action: r.action,
        entityType: r.entityType,
        entityId: r.entityId,
        before: r.before,
        after: r.after,
        ip: r.ip,
      })),
    };
  }
}
