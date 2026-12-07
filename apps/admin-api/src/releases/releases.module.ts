import { Module } from '@nestjs/common';
import { InstallationThrottlerGuard, PublisherThrottlerGuard } from '../common/rate-limit';
import { InstallationAuthGuard } from '../installation-api/installation-auth.guard';
import { OperatorsModule } from '../operators/operators.module';
import { InstallationChannelController } from './installation-channel.controller';
import { ReleasesAdminController } from './releases-admin.controller';
import { ReleasesInstallationController } from './releases-installation.controller';
import { ReleasesPublishController } from './releases-publish.controller';
import { ReleasesService } from './releases.service';
import { TargetResolver } from './target-resolver';

@Module({
  imports: [OperatorsModule],
  controllers: [
    ReleasesAdminController,
    InstallationChannelController,
    ReleasesPublishController,
    ReleasesInstallationController,
  ],
  providers: [ReleasesService, TargetResolver, InstallationAuthGuard, InstallationThrottlerGuard, PublisherThrottlerGuard],
  exports: [TargetResolver],
})
export class ReleasesModule {}
