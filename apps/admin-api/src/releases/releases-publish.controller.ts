import { Body, Controller, HttpCode, Param, Post, Req, UseGuards } from '@nestjs/common';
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
  publish(@Param('productKey') productKey: string, @Body() body: unknown, @Req() req: ServiceTokenRequest) {
    return this.releases.publish(productKey, body, req.serviceToken!.id);
  }
}
