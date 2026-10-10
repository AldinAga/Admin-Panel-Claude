import { Module } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { AuditModule } from './audit/audit.module';
import { AllExceptionsFilter } from './common/errors';
import { DatabaseModule } from './db/database.module';
import { HealthController } from './health.controller';
import { OperatorsModule } from './operators/operators.module';

@Module({
  imports: [DatabaseModule, OperatorsModule, AuditModule],
  controllers: [HealthController],
  // Registered via APP_FILTER so every app built from AppModule (main and
  // tests) maps errors the same way without remembering to wire it.
  providers: [{ provide: APP_FILTER, useClass: AllExceptionsFilter }],
})
export class AppModule {}
