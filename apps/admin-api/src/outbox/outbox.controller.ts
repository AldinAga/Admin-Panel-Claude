import { Body, Controller, Get, HttpCode, Param, Post, Query, Req, UseGuards } from '@nestjs/common';
import { OperatorAuthGuard, OperatorRequest } from '../operators/operator-auth.guard';
import { RequireFreshTotp, RequirePermission } from '../operators/permissions';
import { OutboxService } from './outbox.service';

// Operator view of the event queue the worker drains. Owner only (outbox.manage).
@Controller('admin/v1/outbox')
@UseGuards(OperatorAuthGuard)
export class OutboxController {
  constructor(private readonly outbox: OutboxService) {}

  @Get()
  @RequirePermission('outbox.manage')
  list(@Query() query: Record<string, unknown>) {
    return this.outbox.list(query);
  }

  // Irreversible (the event is never delivered), so the second factor is re-proved.
  // Discarding a subscription.changed event means its installations do not get the
  // reissued licence until a later change enqueues a new event; to recover, make
  // a change that actually alters the subscription (a save that changes nothing
  // enqueues no event).
  @Post(':seq/discard')
  @HttpCode(200)
  @RequirePermission('outbox.manage')
  @RequireFreshTotp()
  discard(@Param('seq') seq: string, @Body() body: unknown, @Req() req: OperatorRequest) {
    return this.outbox.discard(seq, body, { id: req.operator!.id, ip: req.ip });
  }
}
