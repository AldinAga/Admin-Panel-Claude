import { Module } from '@nestjs/common';
import { OperatorsModule } from '../operators/operators.module';
import { OwnerInviteController } from './owner-invite.controller';
import { OwnerInviteService } from './owner-invite.service';
import { SubscriptionsExtendController } from './subscriptions-extend.controller';
import { SubscriptionsReadController } from './subscriptions-read.controller';
import { SubscriptionsController } from './subscriptions.controller';
import { SubscriptionsService } from './subscriptions.service';

@Module({
  imports: [OperatorsModule],
  controllers: [SubscriptionsController, SubscriptionsReadController, SubscriptionsExtendController, OwnerInviteController],
  providers: [SubscriptionsService, OwnerInviteService],
  exports: [SubscriptionsService, OwnerInviteService],
})
export class SubscriptionsModule {}
