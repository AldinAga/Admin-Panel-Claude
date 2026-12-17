import { Body, Controller, Delete, Get, HttpCode, Param, Post, Query, Req, UseGuards } from '@nestjs/common';
import { OperatorAuthGuard, OperatorRequest } from '../operators/operator-auth.guard';
import { Actor } from '../operators/operators.service';
import { RequirePermission } from '../operators/permissions';
import { ReleasesService } from './releases.service';

const actorOf = (req: OperatorRequest): Actor => ({ id: req.operator!.id, ip: req.ip });

// Every route must declare @RequirePermission (a unit test scans for it).
@Controller('admin/v1')
@UseGuards(OperatorAuthGuard)
export class ReleasesAdminController {
  constructor(private readonly releases: ReleasesService) {}

  @Get('releases')
  @RequirePermission('product.read')
  listReleases(@Query() query: Record<string, unknown>) {
    return this.releases.listReleases(query);
  }

  @Get('release-targets')
  @RequirePermission('product.read')
  listTargets(@Query() query: Record<string, unknown>) {
    return this.releases.listTargets(query);
  }

  @Post('release-targets')
  @HttpCode(200)
  @RequirePermission('release.target')
  setTarget(@Body() body: unknown, @Req() req: OperatorRequest) {
    return this.releases.setTarget(body, actorOf(req));
  }

  @Delete('release-targets/:id')
  @HttpCode(204)
  @RequirePermission('release.target')
  clearTarget(@Param('id') id: string, @Req() req: OperatorRequest) {
    return this.releases.clearTarget(id, actorOf(req));
  }
}
