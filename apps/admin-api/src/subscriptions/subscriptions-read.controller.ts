import { Body, Controller, Get, HttpCode, Inject, Param, Post, Query, UseGuards } from '@nestjs/common';
import { and, desc, eq, sql } from 'drizzle-orm';
import { DomainError } from '../common/errors';
import { afterCursor, parseCursor, parseLimit, single, toPage } from '../common/pagination';
import { UUID } from '../common/validation';
import { DB, Db, withTransaction } from '../db/database.module';
import * as schema from '../db/schema';
import { OperatorAuthGuard } from '../operators/operator-auth.guard';
import { RequirePermission } from '../operators/permissions';
import { currentRights, parsePreviewBody, previewRights } from './rights-preview';
import { statusOf, SubscriptionsService } from './subscriptions.service';

const invalid = (message: string) => new DomainError('validation_error', message, 400);

function uuidFilter(name: string, raw: unknown): string | undefined {
  const v = single(name, raw);
  if (v === undefined) return undefined;
  if (!UUID.test(v)) throw invalid(`Parametar "${name}" mora biti ispravan identifikator.`);
  return v;
}

// Global (cross-client) reads over subscriptions. The per-client routes stay in
// SubscriptionsController; this one shares neither its prefix nor its writes.
// Every route must declare @RequirePermission (a unit test scans for it).
@Controller('admin/v1/subscriptions')
@UseGuards(OperatorAuthGuard)
export class SubscriptionsReadController {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly subscriptions: SubscriptionsService,
  ) {}

  @Get()
  @RequirePermission('subscription.read')
  async list(@Query() query: Record<string, unknown>) {
    const limit = parseLimit(query.limit);
    const cursor = parseCursor(query.cursor);
    const productId = uuidFilter('productId', query.productId);
    const clientId = uuidFilter('clientId', query.clientId);
    // The per-client routes' parser, so both answer a bad status the same way (422).
    const status = query.status === undefined ? undefined : statusOf(query.status);
    const s = schema.subscription;
    const rows = await this.db
      .select({
        id: s.id,
        clientId: s.clientId,
        clientName: schema.client.name,
        productId: s.productId,
        productKey: schema.product.key,
        planId: s.planId,
        planName: schema.plan.name,
        status: s.status,
        currentPeriodStart: s.currentPeriodStart,
        currentPeriodEnd: s.currentPeriodEnd,
        discountPercent: s.discountPercent,
        discountUntil: s.discountUntil,
        // Active installations only - the same count the rights preview reports as
        // "affected", so the two numbers an operator sees agree.
        installationCount: sql<number>`(select count(*)::int from ${schema.installation} where ${schema.installation.subscriptionId} = ${s.id} and ${schema.installation.status} = 'active')`,
        ts: sql<string>`${s.createdAt}::text`,
      })
      .from(s)
      .innerJoin(schema.client, eq(schema.client.id, s.clientId))
      .innerJoin(schema.product, eq(schema.product.id, s.productId))
      .innerJoin(schema.plan, eq(schema.plan.id, s.planId))
      .where(
        and(
          productId ? eq(s.productId, productId) : undefined,
          clientId ? eq(s.clientId, clientId) : undefined,
          status ? eq(s.status, status) : undefined,
          afterCursor(s.createdAt, s.id, cursor),
        ),
      )
      .orderBy(desc(s.createdAt), desc(s.id))
      .limit(limit + 1);
    return toPage(
      rows.map(({ ts, ...r }) => ({
        item: {
          ...r,
          currentPeriodStart: r.currentPeriodStart.toISOString(),
          currentPeriodEnd: r.currentPeriodEnd.toISOString(),
          discountPercent: Number(r.discountPercent),
          discountUntil: r.discountUntil ? r.discountUntil.toISOString() : null,
        },
        ts,
        id: r.id,
      })),
      limit,
    );
  }

  // The per-client view plus what the subscription grants today. A permission
  // of its own is not needed: it is the same data subscription.read already
  // exposes per client, reachable here without knowing the client.
  @Get(':id')
  @RequirePermission('subscription.read')
  async get(@Param('id') id: string) {
    const { view, row } = await this.subscriptions.getById(id);
    // Read only, like the preview: nothing here may leave a trace.
    const { rights, grantDrifted } = await withTransaction(this.db, async (tx) => {
      await tx.execute(sql`SET TRANSACTION READ ONLY`);
      return currentRights(tx, row);
    });
    return { ...view, effective: { modules: rights.modules, limits: rights.limits, grantDrifted } };
  }

  // A read in POST clothing (the body is too structured for a query string), so
  // it needs only the read permission. A refusal is a normal 200 answer.
  @Post('preview')
  @HttpCode(200)
  @RequirePermission('subscription.read')
  preview(@Body() body: unknown) {
    return previewRights(this.db, parsePreviewBody(body));
  }
}
