import { Body, Controller, Delete, Param, Post, Req, UseGuards } from '@nestjs/common';
import { OperatorAuthGuard, OperatorRequest } from '../operators/operator-auth.guard';
import { Actor } from '../operators/operators.service';
import { RequireFreshTotp, RequirePermission } from '../operators/permissions';
import { ServiceTokensService } from './service-tokens.service';

const actorOf = (req: OperatorRequest): Actor => ({ id: req.operator!.id, ip: req.ip });

// Operator-facing management of the credentials the manifest endpoint accepts.
@Controller('admin/v1/products/:productId/service-tokens')
@UseGuards(OperatorAuthGuard)
export class ServiceTokensController {
  constructor(private readonly tokens: ServiceTokensService) {}

  // Minting a credential: second factor re-proved for this request.
  @Post()
  @RequirePermission('service_token.manage')
  @RequireFreshTotp()
  create(@Param('productId') productId: string, @Body() body: unknown, @Req() req: OperatorRequest) {
    return this.tokens.create(productId, body, actorOf(req));
  }

  // Revoking is deliberately not behind a fresh TOTP: it must stay fast when a token leaks.
  @Delete(':tokenId')
  @RequirePermission('service_token.manage')
  revoke(@Param('productId') productId: string, @Param('tokenId') tokenId: string, @Req() req: OperatorRequest) {
    return this.tokens.revoke(productId, tokenId, actorOf(req));
  }
}
