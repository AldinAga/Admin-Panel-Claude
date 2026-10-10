import { Module } from '@nestjs/common';
import { KeysModule } from '../keys/keys.module';
import { OperatorsModule } from '../operators/operators.module';
import { InstallationsAdminController, InstallationsPublicController, InstallationsRevokeController } from './installations.controller';
import { InstallationsService } from './installations.service';

@Module({
  imports: [OperatorsModule, KeysModule],
  controllers: [InstallationsAdminController, InstallationsRevokeController, InstallationsPublicController],
  providers: [InstallationsService],
  exports: [InstallationsService],
})
export class InstallationsModule {}
