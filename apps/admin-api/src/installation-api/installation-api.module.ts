import { Module } from '@nestjs/common';
import { KeysModule } from '../keys/keys.module';
import { OperatorsModule } from '../operators/operators.module';
import { InstallationThrottlerGuard } from '../common/rate-limit';
import { InstallationApiController } from './installation-api.controller';
import { InstallationApiService } from './installation-api.service';
import { InstallationAuthGuard } from './installation-auth.guard';

@Module({
  imports: [KeysModule, OperatorsModule],
  controllers: [InstallationApiController],
  providers: [InstallationApiService, InstallationAuthGuard, InstallationThrottlerGuard],
})
export class InstallationApiModule {}
