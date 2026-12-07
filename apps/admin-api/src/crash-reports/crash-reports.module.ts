import { Module } from '@nestjs/common';
import { CrashReportThrottlerGuard } from '../common/rate-limit';
import { InstallationAuthGuard } from '../installation-api/installation-auth.guard';
import { OperatorsModule } from '../operators/operators.module';
import { CrashReportsAdminController } from './crash-reports-admin.controller';
import { CrashReportsController } from './crash-reports.controller';
import { CrashReportsService } from './crash-reports.service';

@Module({
  imports: [OperatorsModule],
  controllers: [CrashReportsController, CrashReportsAdminController],
  providers: [CrashReportsService, InstallationAuthGuard, CrashReportThrottlerGuard],
})
export class CrashReportsModule {}
