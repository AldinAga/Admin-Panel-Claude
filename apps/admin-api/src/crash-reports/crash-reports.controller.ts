import { Body, Controller, HttpCode, Post, Req, UseGuards } from '@nestjs/common';
import { CrashReportThrottlerGuard } from '../common/rate-limit';
import { InstallationAuthGuard, InstallationRequest } from '../installation-api/installation-auth.guard';
import { CrashReportsService } from './crash-reports.service';

// Signed by the installation. Own throttle bucket (30/min) plus the shared /v1 IP backstop.
@Controller('v1/crash-reports')
@UseGuards(CrashReportThrottlerGuard, InstallationAuthGuard)
export class CrashReportsController {
  constructor(private readonly crashes: CrashReportsService) {}

  @Post()
  @HttpCode(202)
  intake(@Req() req: InstallationRequest, @Body() body: unknown) {
    return this.crashes.intake(req.installation!, body, req.rawBody?.length ?? 0);
  }
}
