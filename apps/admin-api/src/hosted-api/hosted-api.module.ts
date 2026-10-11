import { Module } from '@nestjs/common';
import { HostedChangesController, HostedLicenseCheckController } from './hosted-api.controller';
import { HostedApiService } from './hosted-api.service';

@Module({
  controllers: [HostedChangesController, HostedLicenseCheckController],
  providers: [HostedApiService],
})
export class HostedApiModule {}
