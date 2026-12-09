import { Body, Controller, Get, HttpCode, Param, Post, Query, Req, UseGuards } from '@nestjs/common';
import { OperatorAuthGuard, OperatorRequest } from '../operators/operator-auth.guard';
import { Actor } from '../operators/operators.service';
import { RequireFreshTotp, RequirePermission } from '../operators/permissions';
import { CreditNotesService } from './credit-notes.service';

const actorOf = (req: OperatorRequest): Actor => ({ id: req.operator!.id, ip: req.ip });

// Every route must declare @RequirePermission (billing-controllers.spec.ts scans for it).
@Controller('admin/v1')
@UseGuards(OperatorAuthGuard)
export class CreditNotesController {
  constructor(private readonly notes: CreditNotesService) {}

  @Get('credit-notes')
  @RequirePermission('client.read')
  list(@Query() query: Record<string, unknown>) {
    return this.notes.list(query);
  }

  @Get('credit-notes/:id')
  @RequirePermission('client.read')
  get(@Param('id') id: string) {
    return this.notes.get(id);
  }

  // Same bar as a void: invoice.write plus a fresh TOTP.
  @Post('invoices/:id/credit-notes')
  @HttpCode(201)
  @RequirePermission('invoice.write')
  @RequireFreshTotp()
  create(@Param('id') id: string, @Body() body: unknown, @Req() req: OperatorRequest) {
    return this.notes.create(id, body, actorOf(req));
  }
}
