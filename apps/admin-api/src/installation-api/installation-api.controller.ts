import { Body, Controller, Get, Headers, HttpCode, Post, Req, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import { InstallationApiService } from './installation-api.service';
import { InstallationThrottlerGuard } from '../common/rate-limit';
import { InstallationAuthGuard, InstallationRequest } from './installation-auth.guard';

// Does an If-None-Match header (a list of entity tags, `*`, or weak `W/` tags)
// name this ETag? Weak comparison, as RFC 9110 prescribes for If-None-Match.
function etagMatches(header: string | undefined, etag: string): boolean {
  if (!header) return false;
  if (header.trim() === '*') return true;
  return header.split(',').some((tag) => tag.trim().replace(/^W\//, '') === etag);
}

// Installation-facing routes, authenticated by signed request, not by an
// operator session. Not under /admin/v1, so the operator permission scan does
// not (and must not) apply. The throttle guard is listed first so it runs
// before authentication: unauthenticated floods are limited too, and one
// bucket per installation is shared by both routes.
@Controller('v1')
@UseGuards(InstallationThrottlerGuard, InstallationAuthGuard)
export class InstallationApiController {
  constructor(private readonly api: InstallationApiService) {}

  @Get('license')
  async license(
    @Req() req: InstallationRequest,
    @Res({ passthrough: true }) res: Response,
    @Headers('if-none-match') ifNoneMatch?: string,
  ) {
    const current = await this.api.currentLicense(req.installation!);
    const etag = `"${current.revision}"`;
    // A licence is per installation and changes under the client's feet:
    // storable, but revalidated every time.
    res.setHeader('Cache-Control', 'private, no-cache');
    res.setHeader('ETag', etag);
    if (current.refreshError) res.setHeader('X-License-Refresh-Error', current.refreshError);
    // Compared AFTER any refresh, so a client holding the old revision is
    // handed the new licence instead of a 304 for a lease that is running out.
    if (etagMatches(ifNoneMatch, etag)) {
      res.status(304);
      return;
    }
    return current.envelope;
  }

  @Post('heartbeat')
  @HttpCode(200)
  heartbeat(@Req() req: InstallationRequest, @Body() body: unknown, @Res({ passthrough: true }) res: Response) {
    res.setHeader('Cache-Control', 'no-store');
    return this.api.heartbeat(req.installation!, body);
  }
}
