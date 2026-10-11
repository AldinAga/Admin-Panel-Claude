import { Global, Module } from '@nestjs/common';
import { OperatorsModule } from '../operators/operators.module';
import { AuditController } from './audit.controller';
import { AuditService } from './audit.service';

// Global so every later module can inject AuditService without re-importing.
// Imports OperatorsModule only for the guard and its session dependencies.
@Global()
@Module({
  imports: [OperatorsModule],
  controllers: [AuditController],
  providers: [AuditService],
  exports: [AuditService],
})
export class AuditModule {}
