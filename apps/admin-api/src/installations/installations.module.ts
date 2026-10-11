import { Module } from '@nestjs/common';
import { KeysModule } from '../keys/keys.module';
import { OperatorsModule } from '../operators/operators.module';
import { InstallationsAdminController, InstallationsPublicController, InstallationsRevokeController } from './installations.controller';
import { InstallationsReadController } from './installations-read.controller';
import { InstallationsReadService } from './installations-read.service';
import { InstallationsService } from './installations.service';

@Module({
  imports: [OperatorsModule, KeysModule],
  controllers: [InstallationsAdminController, InstallationsRevokeController, InstallationsReadController, InstallationsPublicController],
  providers: [InstallationsService, InstallationsReadService],
  exports: [InstallationsService],
})
export class InstallationsModule {}
