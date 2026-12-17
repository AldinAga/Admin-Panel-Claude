import { Controller, Get, Param, Query, UseGuards } from '@nestjs/common';
import { OperatorAuthGuard } from '../operators/operator-auth.guard';
import { RequirePermission } from '../operators/permissions';
import { FleetService } from './fleet.service';

// Every route must declare @RequirePermission (a unit test scans for it).
@Controller('admin/v1')
@UseGuards(OperatorAuthGuard)
export class FleetController {
  constructor(private readonly fleet: FleetService) {}

  @Get('fleet')
  @RequirePermission('installation.read')
  list(@Query() query: Record<string, unknown>) {
    return this.fleet.list(query);
  }

  @Get('fleet/:installationId')
  @RequirePermission('installation.read')
  get(@Param('installationId') installationId: string) {
    return this.fleet.get(installationId);
  }

  @Get('installations/:id/heartbeats')
  @RequirePermission('installation.read')
  heartbeats(@Param('id') id: string, @Query() query: Record<string, unknown>) {
    return this.fleet.heartbeats(id, query);
  }

  @Get('installations/:id/heartbeats/daily')
  @RequirePermission('installation.read')
  heartbeatsDaily(@Param('id') id: string, @Query() query: Record<string, unknown>) {
    return this.fleet.heartbeatsDaily(id, query);
  }

  @Get('silent-events')
  @RequirePermission('installation.read')
  silentEvents(@Query() query: Record<string, unknown>) {
    return this.fleet.silentEvents(query);
  }
}
