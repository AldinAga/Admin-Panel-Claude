import { Controller, Get, Param, Query, UseGuards } from '@nestjs/common';
import { OperatorAuthGuard } from '../operators/operator-auth.guard';
import { RequirePermission } from '../operators/permissions';
import { CrashReportsService } from './crash-reports.service';

// Every route must declare @RequirePermission (a unit test scans for it).
@Controller('admin/v1/crash-reports')
@UseGuards(OperatorAuthGuard)
export class CrashReportsAdminController {
  constructor(private readonly crashes: CrashReportsService) {}

  @Get()
  @RequirePermission('installation.read')
  list(@Query() query: Record<string, unknown>) {
    return this.crashes.list(query);
  }

  @Get(':id')
  @RequirePermission('installation.read')
  get(@Param('id') id: string) {
    return this.crashes.get(id);
  }
}
