import { Body, Controller, Delete, Get, Header, HttpCode, Param, Post, Req, UseGuards } from '@nestjs/common';
import { ApiKeysService } from './api-keys.service';
import { OperatorAuthGuard, OperatorRequest } from './operator-auth.guard';
import { Actor } from './operators.service';
import { AnySession, RequireFreshTotp } from './permissions';

const actorOf = (req: OperatorRequest): Actor => ({ id: req.operator!.id, ip: req.ip });

// Any signed-in operator manages THEIR OWN keys, and every call re-proves the second factor (X-TOTP). These routes
// are marked session_only in api-key-scopes.ts, so a key can never create, list or revoke keys.
@Controller('admin/v1/api-keys')
@UseGuards(OperatorAuthGuard)
export class ApiKeysController {
  constructor(private readonly keys: ApiKeysService) {}

  // The response carries the key once; nothing may cache it.
  @Post()
  @AnySession()
  @RequireFreshTotp()
  @Header('Cache-Control', 'no-store')
  create(@Body() body: unknown, @Req() req: OperatorRequest) {
    return this.keys.create(body, actorOf(req), req.operator!.sessionId);
  }

  @Get()
  @AnySession()
  @RequireFreshTotp()
  list(@Req() req: OperatorRequest) {
    return this.keys.list(actorOf(req));
  }

  @Delete(':id')
  @HttpCode(204)
  @AnySession()
  @RequireFreshTotp()
  async revoke(@Param('id') id: string, @Req() req: OperatorRequest): Promise<void> {
    await this.keys.revoke(id, actorOf(req));
  }
}
