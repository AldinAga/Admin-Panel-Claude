import { Body, Controller, Get, HttpCode, Param, Post, Query, Req, UseGuards } from '@nestjs/common';
import { HostedThrottlerGuard } from '../common/rate-limit';
import { OwnerInviteService } from '../subscriptions/owner-invite.service';
import { ProductFromToken, ServiceTokenGuard, ServiceTokenRequest } from '../service-tokens/service-token.guard';
import { HostedApiService } from './hosted-api.service';

// Hosted services (our own product backends) read the subscription change feed.
// Authenticated by a hosted_service token, never an operator session; a test
// scans that every route here carries the guard with that role.
@Controller('v1/products/:productKey/changes')
@UseGuards(HostedThrottlerGuard, ServiceTokenGuard('hosted_service'))
export class HostedChangesController {
  constructor(private readonly hosted: HostedApiService) {}

  @Get()
  changes(@Query() query: Record<string, unknown>, @Req() req: ServiceTokenRequest) {
    return this.hosted.changes(req.serviceToken!.productId, query);
  }
}

// A child product reads the clients behind its subscriptions. :productKey is
// checked against the token by the guard; the lookup itself is by the token's
// product, so a client of another product is a 404, never a 403.
@Controller('v1/products/:productKey/clients')
@UseGuards(HostedThrottlerGuard, ServiceTokenGuard('hosted_service'))
export class HostedClientsController {
  constructor(private readonly hosted: HostedApiService) {}

  @Get(':clientId')
  get(@Param('clientId') clientId: string, @Req() req: ServiceTokenRequest) {
    return this.hosted.getClient(req.serviceToken!.productId, clientId);
  }
}

// A child asks for an on-prem installation for one of its clients; the
// activation code in the answer is shown once, as for an operator.
@Controller('v1/products/:productKey/installations')
@UseGuards(HostedThrottlerGuard, ServiceTokenGuard('hosted_service'))
export class HostedInstallationsController {
  constructor(private readonly hosted: HostedApiService) {}

  @Post()
  request(@Body() body: unknown, @Req() req: ServiceTokenRequest) {
    return this.hosted.requestInstallation(req.serviceToken!, body, req.ip);
  }
}

// No :productKey in the path on purpose: the product comes only from the token.
@Controller('v1/licenses')
@UseGuards(HostedThrottlerGuard, ServiceTokenGuard('hosted_service'))
export class HostedLicenseCheckController {
  constructor(private readonly hosted: HostedApiService) {}

  @Post('check')
  @ProductFromToken()
  @HttpCode(200)
  check(@Body() body: unknown, @Req() req: ServiceTokenRequest) {
    return this.hosted.check(req.serviceToken!.productId, body);
  }
}

// A child reads the owner invite of one of ITS subscriptions and claims it once
// the owner has proved the code. Both lookups are scoped to the token's product,
// so a subscription of another product is a 404, never a 403.
@Controller('v1/products/:productKey/subscriptions/:subscriptionId/owner-invite')
@UseGuards(HostedThrottlerGuard, ServiceTokenGuard('hosted_service'))
export class HostedOwnerInviteController {
  constructor(private readonly invites: OwnerInviteService) {}

  @Get()
  read(@Param('subscriptionId') subscriptionId: string, @Req() req: ServiceTokenRequest) {
    return this.invites.read(req.serviceToken!.productId, subscriptionId);
  }

  @Post('claim')
  @HttpCode(200)
  claim(@Param('subscriptionId') subscriptionId: string, @Body() body: unknown, @Req() req: ServiceTokenRequest) {
    return this.invites.claim(req.serviceToken!, subscriptionId, body, req.ip);
  }
}
