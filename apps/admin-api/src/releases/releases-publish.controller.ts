import { Body, Controller, HttpCode, Post, Req, UseGuards } from '@nestjs/common';
import { PublisherThrottlerGuard } from '../common/rate-limit';
import { ServiceTokenGuard, ServiceTokenRequest } from '../service-tokens/service-token.guard';
import { ReleasesService } from './releases.service';

// Product CI publishes releases here, authenticated by a product-scoped service
// token, never by an operator session (same model as manifests).
@Controller('v1/products/:productKey/releases')
@UseGuards(PublisherThrottlerGuard, ServiceTokenGuard('product_publisher'))
export class ReleasesPublishController {
  constructor(private readonly releases: ReleasesService) {}

  @Post()
  @HttpCode(201)
  // :productKey was already matched to the token by the guard; the token's product is used.
  publish(@Body() body: unknown, @Req() req: ServiceTokenRequest) {
    return this.releases.publish(body, req.serviceToken!, req.ip);
  }
}
