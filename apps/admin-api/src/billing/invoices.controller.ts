import { Body, Controller, Get, HttpCode, Param, Post, Query, Req, UseGuards } from '@nestjs/common';
import { OperatorAuthGuard, OperatorRequest } from '../operators/operator-auth.guard';
import { Actor } from '../operators/operators.service';
import { RequireFreshTotp, RequirePermission } from '../operators/permissions';
import { InvoicesService } from './invoices.service';

const actorOf = (req: OperatorRequest): Actor => ({ id: req.operator!.id, ip: req.ip });

// Every route must declare @RequirePermission (billing-controllers.spec.ts scans for it).
@Controller('admin/v1')
@UseGuards(OperatorAuthGuard)
export class InvoicesController {
  constructor(private readonly invoices: InvoicesService) {}

  @Get('invoices')
  @RequirePermission('client.read')
  list(@Query() query: Record<string, unknown>) {
    return this.invoices.list(query);
  }

  @Get('invoices/:id')
  @RequirePermission('client.read')
  get(@Param('id') id: string) {
    return this.invoices.get(id);
  }

  @Post('invoices')
  @HttpCode(201)
  @RequirePermission('invoice.write')
  create(@Body() body: unknown, @Req() req: OperatorRequest) {
    return this.invoices.create(body, actorOf(req));
  }

  @Post('invoices/:id/void')
  @HttpCode(200)
  @RequirePermission('invoice.write')
  @RequireFreshTotp()
  void(@Param('id') id: string, @Body() body: unknown, @Req() req: OperatorRequest) {
    return this.invoices.void(id, body, actorOf(req));
  }
}
