import { Module } from '@nestjs/common';
import { PublisherThrottlerGuard } from '../common/rate-limit';
import { OperatorsModule } from '../operators/operators.module';
import { CatalogueController, CatalogueService } from './catalogue.controller';
import { ManifestsController } from './manifests.controller';
import { ManifestsService } from './manifests.service';
import { ProductsController } from './products.controller';
import { ProductsService } from './products.service';

@Module({
  imports: [OperatorsModule],
  controllers: [ProductsController, ManifestsController, CatalogueController],
  providers: [ProductsService, ManifestsService, CatalogueService, PublisherThrottlerGuard],
  exports: [ProductsService],
})
export class ProductsModule {}
