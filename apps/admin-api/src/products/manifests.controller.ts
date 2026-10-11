import { Body, Controller, Post, Req, UseGuards } from '@nestjs/common';
import { PublisherThrottlerGuard } from '../common/rate-limit';
import { ServiceTokenGuard, ServiceTokenRequest } from '../service-tokens/service-token.guard';
import { ManifestsService } from './manifests.service';

// Public API for product CI, not an operator route: authenticated by a
// product-scoped service token, never by an operator session. A test scans
// that every route here carries the ServiceTokenGuard.
@Controller('v1/products/:productKey/manifests')
@UseGuards(PublisherThrottlerGuard, ServiceTokenGuard('product_publisher'))
export class ManifestsController {
  constructor(private readonly manifests: ManifestsService) {}

  @Post()
  publish(@Body() body: unknown, @Req() req: ServiceTokenRequest) {
    return this.manifests.publish(body, req.serviceToken!, req.ip);
  }
}
