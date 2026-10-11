import { Module } from '@nestjs/common';
import { HostedThrottlerGuard } from '../common/rate-limit';
import { OperatorsModule } from '../operators/operators.module';
import { HostedChangesController, HostedLicenseCheckController } from './hosted-api.controller';
import { HostedApiService } from './hosted-api.service';

@Module({
  imports: [OperatorsModule],
  controllers: [HostedChangesController, HostedLicenseCheckController],
  providers: [HostedApiService, HostedThrottlerGuard],
})
export class HostedApiModule {}
