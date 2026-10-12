import { Module } from '@nestjs/common';
import { HostedThrottlerGuard } from '../common/rate-limit';
import { InstallationsModule } from '../installations/installations.module';
import { OperatorsModule } from '../operators/operators.module';
import { SubscriptionsModule } from '../subscriptions/subscriptions.module';
import {
  HostedChangesController,
  HostedClientsController,
  HostedInstallationsController,
  HostedLicenseCheckController,
  HostedOwnerInviteController,
} from './hosted-api.controller';
import { HostedApiService } from './hosted-api.service';

@Module({
  imports: [OperatorsModule, InstallationsModule, SubscriptionsModule],
  controllers: [HostedChangesController, HostedClientsController, HostedInstallationsController, HostedLicenseCheckController, HostedOwnerInviteController],
  providers: [HostedApiService, HostedThrottlerGuard],
})
export class HostedApiModule {}
