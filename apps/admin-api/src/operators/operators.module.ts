import { Module } from '@nestjs/common';
import { ThrottlerModule } from '@nestjs/throttler';
import { AuthController } from './auth.controller';
import { loginThrottlers } from './login-throttle';
import { OperatorAuthGuard } from './operator-auth.guard';
import { OperatorsController } from './operators.controller';
import { OperatorsService } from './operators.service';
import { SessionsService } from './sessions.service';

// Exports the guard and its dependencies so later modules can protect their
// own controllers with @UseGuards(OperatorAuthGuard) by importing this module.
@Module({
  imports: [ThrottlerModule.forRoot(loginThrottlers())],
  controllers: [AuthController, OperatorsController],
  providers: [SessionsService, OperatorAuthGuard, OperatorsService],
  // ThrottlerModule is re-exported so the public activation route can use the
  // same options and storage with its own guard.
  exports: [SessionsService, OperatorAuthGuard, ThrottlerModule],
})
export class OperatorsModule {}
