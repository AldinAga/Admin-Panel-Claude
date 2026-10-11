import { Body, Controller, Get, Param, Patch, Post, Query, Req, UseGuards } from '@nestjs/common';
import { OperatorAuthGuard, OperatorRequest } from '../operators/operator-auth.guard';
import { Actor } from '../operators/operators.service';
import { RequirePermission } from '../operators/permissions';
import { ClientsService } from './clients.service';

const actorOf = (req: OperatorRequest): Actor => ({ id: req.operator!.id, ip: req.ip });

// Every route must declare @RequirePermission (a unit test scans for it).
@Controller('admin/v1/clients')
@UseGuards(OperatorAuthGuard)
export class ClientsController {
  constructor(private readonly clients: ClientsService) {}

  @Post()
  @RequirePermission('client.write')
  create(@Body() body: unknown, @Req() req: OperatorRequest) {
    return this.clients.create(body, actorOf(req));
  }

  @Get()
  @RequirePermission('client.read')
  list(@Query() query: Record<string, unknown>) {
    return this.clients.list(query);
  }

  @Get(':id')
  @RequirePermission('client.read')
  get(@Param('id') id: string) {
    return this.clients.get(id);
  }

  @Patch(':id')
  @RequirePermission('client.write')
  patch(@Param('id') id: string, @Body() body: unknown, @Req() req: OperatorRequest) {
    return this.clients.patch(id, body, actorOf(req));
  }
}
