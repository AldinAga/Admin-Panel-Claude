import { Controller, Get, Req, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import { InstallationThrottlerGuard } from '../common/rate-limit';
import { InstallationAuthGuard, InstallationRequest } from '../installation-api/installation-auth.guard';
import { ReleasesService } from './releases.service';

// Signed by the installation, like /v1/license and /v1/heartbeat; one throttle
// bucket is shared with them.
@Controller('v1/releases')
@UseGuards(InstallationThrottlerGuard, InstallationAuthGuard)
export class ReleasesInstallationController {
  constructor(private readonly releases: ReleasesService) {}

  @Get('target')
  target(@Req() req: InstallationRequest, @Res({ passthrough: true }) res: Response) {
    res.setHeader('Cache-Control', 'no-store');
    return this.releases.targetFor(req.installation!);
  }
}
