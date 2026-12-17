import { Body, Controller, Get, HttpCode, Param, Post, Query, Req, UseGuards } from '@nestjs/common';
import { OperatorAuthGuard, OperatorRequest } from '../operators/operator-auth.guard';
import { Actor } from '../operators/operators.service';
import { RequireFreshTotp, RequirePermission } from '../operators/permissions';
import { PaymentsService } from './payments.service';

const actorOf = (req: OperatorRequest): Actor => ({ id: req.operator!.id, ip: req.ip });

// Every route must declare @RequirePermission (billing-controllers.spec.ts scans for it).
@Controller('admin/v1')
@UseGuards(OperatorAuthGuard)
export class PaymentsController {
  constructor(private readonly payments: PaymentsService) {}

  @Get('payments')
  @RequirePermission('client.read')
  list(@Query() query: Record<string, unknown>) {
    return this.payments.list(query);
  }

  @Get('payments/:id')
  @RequirePermission('client.read')
  get(@Param('id') id: string) {
    return this.payments.get(id);
  }

  @Post('payments')
  @HttpCode(201)
  @RequirePermission('invoice.write')
  post(@Body() body: unknown, @Req() req: OperatorRequest) {
    return this.payments.create(body, actorOf(req));
  }

  @Post('payments/:id/allocations')
  @HttpCode(201)
  @RequirePermission('invoice.write')
  allocate(@Param('id') id: string, @Body() body: unknown, @Req() req: OperatorRequest) {
    return this.payments.allocate(id, body, actorOf(req));
  }

  @Post('payments/:id/reverse')
  @HttpCode(200)
  @RequirePermission('invoice.write')
  @RequireFreshTotp()
  reverse(@Param('id') id: string, @Body() body: unknown, @Req() req: OperatorRequest) {
    return this.payments.reverse(id, body, actorOf(req));
  }
}
