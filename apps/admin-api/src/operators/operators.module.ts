import { Module } from '@nestjs/common';
import { ThrottlerModule } from '@nestjs/throttler';
import { parseThrottleMultiplier } from '../config';
import { ApiKeysController } from './api-keys.controller';
import { ApiKeysService } from './api-keys.service';
import { AuthController } from './auth.controller';
import { LoginAuditService } from './login-audit';
import { loginThrottlers } from './login-throttle';
import { OperatorAuthGuard } from './operator-auth.guard';
import { OperatorsController } from './operators.controller';
import { OperatorsService } from './operators.service';
import { SessionsService } from './sessions.service';

// Exports the guard and its dependencies so later modules can protect their
// own controllers with @UseGuards(OperatorAuthGuard) by importing this module.
@Module({
  imports: [ThrottlerModule.forRootAsync({ useFactory: () => loginThrottlers({ multiplier: parseThrottleMultiplier(process.env) }) })],
  controllers: [AuthController, OperatorsController, ApiKeysController],
  providers: [SessionsService, LoginAuditService, OperatorAuthGuard, OperatorsService, ApiKeysService],
  // ThrottlerModule is re-exported so the public activation route can use the
  // same options and storage with its own guard.
  exports: [SessionsService, ApiKeysService, OperatorAuthGuard, ThrottlerModule],
})
export class OperatorsModule {}
