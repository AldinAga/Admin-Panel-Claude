import { Module } from '@nestjs/common';
import { KeysModule } from '../keys/keys.module';
import { InstallationApiController } from './installation-api.controller';
import { InstallationApiService } from './installation-api.service';
import { InstallationAuthGuard } from './installation-auth.guard';

@Module({
  imports: [KeysModule],
  controllers: [InstallationApiController],
  providers: [InstallationApiService, InstallationAuthGuard],
})
export class InstallationApiModule {}
