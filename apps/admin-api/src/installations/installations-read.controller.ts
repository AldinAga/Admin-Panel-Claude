import { Controller, Get, Param, Query, UseGuards } from '@nestjs/common';
import { OperatorAuthGuard } from '../operators/operator-auth.guard';
import { RequirePermission } from '../operators/permissions';
import { InstallationsReadService } from './installations-read.service';

// Every route must declare @RequirePermission (a unit test scans for it).
// Shares the path prefix with InstallationsRevokeController; the verbs differ.
@Controller('admin/v1/installations')
@UseGuards(OperatorAuthGuard)
export class InstallationsReadController {
  constructor(private readonly reads: InstallationsReadService) {}

  @Get()
  @RequirePermission('installation.read')
  list(@Query() query: Record<string, unknown>) {
    return this.reads.list(query);
  }

  @Get(':id')
  @RequirePermission('installation.read')
  get(@Param('id') id: string) {
    return this.reads.get(id);
  }
}
