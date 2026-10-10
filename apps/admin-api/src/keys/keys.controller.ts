import { Controller, Get, Header, Post, Req, UseGuards } from '@nestjs/common';
import { OperatorAuthGuard, OperatorRequest } from '../operators/operator-auth.guard';
import { RequireFreshTotp, RequirePermission } from '../operators/permissions';
import { KeysService } from './keys.service';

@Controller('admin/v1/keys')
@UseGuards(OperatorAuthGuard)
export class KeysAdminController {
  constructor(private readonly keys: KeysService) {}

  @Post('rotate')
  @RequirePermission('key.rotate')
  @RequireFreshTotp()
  rotate(@Req() req: OperatorRequest) {
    return this.keys.rotate({ id: req.operator!.id, ip: req.ip });
  }
}

// Public on purpose: installations fetch the signed key set without credentials.
// The set is self-authenticating (acceptKeySet verifies its signature against
// the set they already trust), so serving it openly leaks nothing.
@Controller('v1/keys')
export class KeysPublicController {
  constructor(private readonly keys: KeysService) {}

  @Get()
  @Header('Cache-Control', 'public, max-age=300')
  latest() {
    return this.keys.latestKeySet();
  }
}
