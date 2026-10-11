import { Body, Controller, Delete, Get, Param, Post, Query, Req, UseGuards } from '@nestjs/common';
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

  @Get()
  @RequirePermission('service_token.manage')
  list(@Param('productId') productId: string, @Query() query: Record<string, unknown>) {
    return this.tokens.list(productId, query);
  }

  // Minting a credential: second factor re-proved for this request.
  @Post()
  @RequirePermission('service_token.manage')
  @RequireFreshTotp()
  create(@Param('productId') productId: string, @Body() body: unknown, @Req() req: OperatorRequest) {
    return this.tokens.create(productId, body, actorOf(req));
  }

  // Revoking is a security-relevant change to a credential's lifecycle and needs
  // the second factor re-proved like minting does: a stolen session alone must
  // not be able to lock the legitimate publisher out.
  @Delete(':tokenId')
  @RequirePermission('service_token.manage')
  @RequireFreshTotp()
  revoke(@Param('productId') productId: string, @Param('tokenId') tokenId: string, @Req() req: OperatorRequest) {
    return this.tokens.revoke(productId, tokenId, actorOf(req));
  }
}
