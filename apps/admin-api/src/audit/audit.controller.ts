import { Controller, Get, Inject, Query, UseGuards } from '@nestjs/common';
import { and, desc, eq, lt } from 'drizzle-orm';
import { DomainError } from '../common/errors';
import { encodeSeqCursor, parseLimit, parseSeqCursor, single } from '../common/pagination';
import { DB, Db } from '../db/database.module';
import * as schema from '../db/schema';
import { OperatorAuthGuard } from '../operators/operator-auth.guard';
import { RequirePermission } from '../operators/permissions';

const invalid = (message: string) => new DomainError('validation_error', message, 400);

@Controller('admin/v1/audit')
@UseGuards(OperatorAuthGuard)
export class AuditController {
  constructor(@Inject(DB) private readonly db: Db) {}

  @Get()
  @RequirePermission('audit.read')
  async list(@Query() query: Record<string, unknown>) {
    const entityType = single('entityType', query.entityType);
    const entityId = single('entityId', query.entityId);
    if (entityId !== undefined && entityType === undefined) {
      // Entity ids are only unique within a type; an id alone would mix entities.
      throw invalid('Uz entityId je obavezan i entityType.');
    }
    const limit = parseLimit(query.limit);
    const after = parseSeqCursor(query.cursor);

    const filters = [];
    if (entityType !== undefined) filters.push(eq(schema.auditEvent.entityType, entityType));
    if (entityId !== undefined) filters.push(eq(schema.auditEvent.entityId, entityId));

    if (after !== undefined) filters.push(lt(schema.auditEvent.seq, after));

    // limit + 1: the extra row only proves another page exists.
    const rows = await this.db
      .select()
      .from(schema.auditEvent)
      .where(filters.length ? and(...filters) : undefined)
      // seq, not created_at: events of one transaction share created_at.
      .orderBy(desc(schema.auditEvent.seq))
      .limit(limit + 1);
    const page = rows.slice(0, limit);

    return {
      items: page.map((r) => ({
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
      nextCursor: rows.length > limit ? encodeSeqCursor(page[page.length - 1].seq) : null,
    };
  }
}
