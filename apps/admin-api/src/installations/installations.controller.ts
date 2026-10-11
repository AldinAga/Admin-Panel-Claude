import { Body, Controller, HttpCode, Param, Post, Req, UseGuards } from '@nestjs/common';
import { SkipThrottle } from '@nestjs/throttler';
import type { Request } from 'express';
import { OperatorAuthGuard, OperatorRequest } from '../operators/operator-auth.guard';
import { RequireFreshTotp, RequirePermission } from '../operators/permissions';
import { ActivationThrottlerGuard } from './activation-throttle';
import { InstallationsService } from './installations.service';

// Every route must declare @RequirePermission (a unit test scans for it).
@Controller('admin/v1/subscriptions/:subscriptionId/installations')
@UseGuards(OperatorAuthGuard)
export class InstallationsAdminController {
  constructor(private readonly installations: InstallationsService) {}

  @Post()
  @RequirePermission('installation.create')
  create(@Param('subscriptionId') subscriptionId: string, @Body() body: unknown, @Req() req: OperatorRequest) {
    return this.installations.create(subscriptionId, body, { id: req.operator!.id, ip: req.ip });
  }
}

@Controller('admin/v1/installations')
@UseGuards(OperatorAuthGuard)
export class InstallationsRevokeController {
  constructor(private readonly installations: InstallationsService) {}

  // Irreversible and it cuts a customer off, so it re-proves the second factor.
  @Post(':id/revoke')
  @HttpCode(200)
  @RequirePermission('installation.revoke')
  @RequireFreshTotp()
  revoke(@Param('id') id: string, @Body() body: unknown, @Req() req: OperatorRequest) {
    return this.installations.revoke(id, body, { id: req.operator!.id, ip: req.ip });
  }
}

// Public on purpose: a fresh installation has no credentials yet; the
// single-use code is the credential. Throttled per IP instead of guarded.
@Controller('v1/installations')
export class InstallationsPublicController {
  constructor(private readonly installations: InstallationsService) {}

  @Post('activate')
  @HttpCode(200)
  @UseGuards(ActivationThrottlerGuard)
  // The login buckets belong to the login route.
  @SkipThrottle({ ip: true, email: true })
  activate(@Body() body: unknown, @Req() req: Request) {
    return this.installations.activate(body, req.ip);
  }
}
