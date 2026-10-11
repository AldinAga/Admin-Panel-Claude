import { Body, Controller, Get, Param, Patch, Post, Query, Req, UseGuards } from '@nestjs/common';
import { OperatorAuthGuard, OperatorRequest } from '../operators/operator-auth.guard';
import { Actor } from '../operators/operators.service';
import { RequirePermission } from '../operators/permissions';
import { SubscriptionsService } from './subscriptions.service';

const actorOf = (req: OperatorRequest): Actor => ({ id: req.operator!.id, ip: req.ip });

// Every route must declare @RequirePermission (a unit test scans for it).
@Controller('admin/v1/clients/:clientId/subscriptions')
@UseGuards(OperatorAuthGuard)
export class SubscriptionsController {
  constructor(private readonly subscriptions: SubscriptionsService) {}

  @Post()
  @RequirePermission('subscription.write')
  create(@Param('clientId') clientId: string, @Body() body: unknown, @Req() req: OperatorRequest) {
    return this.subscriptions.create(clientId, body, actorOf(req));
  }

  @Get()
  @RequirePermission('subscription.read')
  list(@Param('clientId') clientId: string, @Query() query: Record<string, unknown>) {
    return this.subscriptions.list(clientId, query);
  }

  @Get(':id')
  @RequirePermission('subscription.read')
  get(@Param('clientId') clientId: string, @Param('id') id: string) {
    return this.subscriptions.get(clientId, id);
  }

  @Patch(':id')
  @RequirePermission('subscription.write')
  patch(
    @Param('clientId') clientId: string,
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: OperatorRequest,
  ) {
    return this.subscriptions.patch(clientId, id, body, actorOf(req));
  }
}
