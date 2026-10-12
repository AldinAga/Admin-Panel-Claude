import { Module } from '@nestjs/common';
import { HostedThrottlerGuard } from '../common/rate-limit';
import { InstallationsModule } from '../installations/installations.module';
import { OperatorsModule } from '../operators/operators.module';
import {
  HostedChangesController,
  HostedClientsController,
  HostedInstallationsController,
  HostedLicenseCheckController,
} from './hosted-api.controller';
import { HostedApiService } from './hosted-api.service';

@Module({
  imports: [OperatorsModule, InstallationsModule],
  controllers: [HostedChangesController, HostedClientsController, HostedInstallationsController, HostedLicenseCheckController],
  providers: [HostedApiService, HostedThrottlerGuard],
})
export class HostedApiModule {}
