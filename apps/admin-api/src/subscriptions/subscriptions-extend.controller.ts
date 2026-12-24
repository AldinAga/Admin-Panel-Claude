import { Body, Controller, HttpCode, Param, Post, Req, UseGuards } from '@nestjs/common';
import { OperatorAuthGuard, OperatorRequest } from '../operators/operator-auth.guard';
import { Actor } from '../operators/operators.service';
import { RequirePermission } from '../operators/permissions';
import { SubscriptionsService } from './subscriptions.service';

const actorOf = (req: OperatorRequest): Actor => ({ id: req.operator!.id, ip: req.ip });

// Every route must declare @RequirePermission (a unit test scans for it).
@Controller('admin/v1/subscriptions')
@UseGuards(OperatorAuthGuard)
export class SubscriptionsExtendController {
  constructor(private readonly subscriptions: SubscriptionsService) {}

  // The same rule as PATCH /admin/v1/clients/:clientId/subscriptions/:id with a later currentPeriodEnd, asked as
  // "N more days": SubscriptionsService.extend() builds that PATCH and runs it.
  @Post(':id/extend')
  @HttpCode(200)
  @RequirePermission('subscription.write')
  extend(@Param('id') id: string, @Body() body: unknown, @Req() req: OperatorRequest) {
    return this.subscriptions.extend(id, body, actorOf(req));
  }
}
