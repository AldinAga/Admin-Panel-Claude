import { Body, Controller, Param, Patch, Req, UseGuards } from '@nestjs/common';
import { OperatorAuthGuard, OperatorRequest } from '../operators/operator-auth.guard';
import { RequirePermission } from '../operators/permissions';
import { ReleasesService } from './releases.service';

// Every route must declare @RequirePermission (a unit test scans for it).
@Controller('admin/v1/installations')
@UseGuards(OperatorAuthGuard)
export class InstallationChannelController {
  constructor(private readonly releases: ReleasesService) {}

  @Patch(':id/channel')
  @RequirePermission('release.target')
  setChannel(@Param('id') id: string, @Body() body: unknown, @Req() req: OperatorRequest) {
    return this.releases.setChannel(id, body, { id: req.operator!.id, ip: req.ip });
  }
}
