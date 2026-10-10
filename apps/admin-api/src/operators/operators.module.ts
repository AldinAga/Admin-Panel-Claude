import { Module } from '@nestjs/common';
import { AuthController } from './auth.controller';
import { OperatorAuthGuard } from './operator-auth.guard';
import { OperatorsController } from './operators.controller';
import { OperatorsService } from './operators.service';
import { SessionsService } from './sessions.service';

// Exports the guard and its dependencies so later modules can protect their
// own controllers with @UseGuards(OperatorAuthGuard) by importing this module.
@Module({
  controllers: [AuthController, OperatorsController],
  providers: [SessionsService, OperatorAuthGuard, OperatorsService],
  exports: [SessionsService, OperatorAuthGuard],
})
export class OperatorsModule {}
