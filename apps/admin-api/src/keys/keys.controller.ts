import { Controller, Get, HttpCode, Param, Post, Query, Req, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import { DomainError } from '../common/errors';
import { KeysThrottlerGuard } from '../common/rate-limit';
import { OperatorAuthGuard, OperatorRequest } from '../operators/operator-auth.guard';
import { RequireFreshTotp, RequirePermission } from '../operators/permissions';
import { KeysService } from './keys.service';

@Controller('admin/v1/keys')
@UseGuards(OperatorAuthGuard)
export class KeysAdminController {
  constructor(private readonly keys: KeysService) {}

  @Get()
  @RequirePermission('key.rotate')
  list() {
    return this.keys.listKeys();
  }

  @Post('rotate')
  @RequirePermission('key.rotate')
  @RequireFreshTotp()
  rotate(@Req() req: OperatorRequest) {
    return this.keys.rotate({ id: req.operator!.id, ip: req.ip });
  }

  @Post(':keyId/revoke')
  @HttpCode(200)
  @RequirePermission('key.rotate')
  @RequireFreshTotp()
  revoke(@Req() req: OperatorRequest, @Param('keyId') keyId: string) {
    return this.keys.revoke({ id: req.operator!.id, ip: req.ip }, keyId);
  }
}

// Strict: ISO 8601 UTC with a Z, so the cursor means one instant everywhere.
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$/;

function parseSince(raw: unknown): Date {
  const date = typeof raw === 'string' && ISO_UTC.test(raw) ? new Date(raw) : null;
  if (!date || Number.isNaN(date.getTime()) || date.toISOString().slice(0, 19) !== raw!.toString().slice(0, 19)) {
    throw new DomainError('invalid_since', 'Parametar "since" mora biti ISO 8601 UTC vreme (npr. 2030-01-01T00:00:00.000Z).', 400);
  }
  return date;
}

// Public on purpose: installations fetch the signed key set without credentials.
// The set is self-authenticating (acceptKeySet verifies its signature against
// the set they already trust), so serving it openly leaks nothing.
@Controller('v1/keys')
@UseGuards(KeysThrottlerGuard)
export class KeysPublicController {
  constructor(private readonly keys: KeysService) {}

  // The cache header is set here, after the lookup succeeded, so a 503 or 400
  // is never cached by a proxy for five minutes.
  @Get()
  async latest(@Query('since') since: unknown, @Res({ passthrough: true }) res: Response) {
    const body = since === undefined ? await this.keys.latestKeySet() : await this.keys.keySetsSince(parseSince(since));
    res.setHeader('Cache-Control', 'public, max-age=300');
    return body;
  }
}
