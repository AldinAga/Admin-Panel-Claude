import { Body, Controller, Param, Post, Req, UseGuards } from '@nestjs/common';
import { OperatorAuthGuard, OperatorRequest } from '../operators/operator-auth.guard';
import { RequireFreshTotp, RequirePermission } from '../operators/permissions';
import { OwnerInviteService } from './owner-invite.service';

// Every route must declare @RequirePermission (a unit test scans for it).
@Controller('admin/v1/subscriptions/:subscriptionId/owner-invite')
@UseGuards(OperatorAuthGuard)
export class OwnerInviteController {
  constructor(private readonly invites: OwnerInviteService) {}

  // The answer carries a credential for a customer's account, shown once, so the
  // operator re-proves the second factor like for any other one-time secret.
  @Post()
  @RequirePermission('subscription.write')
  @RequireFreshTotp()
  issue(@Param('subscriptionId') subscriptionId: string, @Body() body: unknown, @Req() req: OperatorRequest) {
    return this.invites.issue(subscriptionId, body, { id: req.operator!.id, ip: req.ip });
  }
}
