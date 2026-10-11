import { Module } from '@nestjs/common';
import { OperatorsModule } from '../operators/operators.module';
import { SubscriptionsReadController } from './subscriptions-read.controller';
import { SubscriptionsController } from './subscriptions.controller';
import { SubscriptionsService } from './subscriptions.service';

@Module({
  imports: [OperatorsModule],
  controllers: [SubscriptionsController, SubscriptionsReadController],
  providers: [SubscriptionsService],
  exports: [SubscriptionsService],
})
export class SubscriptionsModule {}
