import { Body, Controller, Get, HttpCode, Post, Query, Req, UseGuards } from '@nestjs/common';
import { HostedThrottlerGuard } from '../common/rate-limit';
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
