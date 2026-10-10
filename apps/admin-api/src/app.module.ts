import { Module } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { DomainErrorFilter } from './common/errors';
import { HealthController } from './health.controller';

@Module({
  controllers: [HealthController],
  // Registered via APP_FILTER so every app built from AppModule (main and
  // tests) maps DomainError the same way without remembering to wire it.
  providers: [{ provide: APP_FILTER, useClass: DomainErrorFilter }],
})
export class AppModule {}
