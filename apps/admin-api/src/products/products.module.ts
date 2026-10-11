import { Module } from '@nestjs/common';
import { OperatorsModule } from '../operators/operators.module';
import { ManifestsController } from './manifests.controller';
import { ManifestsService } from './manifests.service';
import { ProductsController } from './products.controller';
import { ProductsService } from './products.service';

@Module({
  imports: [OperatorsModule],
  controllers: [ProductsController, ManifestsController],
  providers: [ProductsService, ManifestsService],
  exports: [ProductsService],
})
export class ProductsModule {}
