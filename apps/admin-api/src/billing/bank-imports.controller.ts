import { Body, Controller, Get, HttpCode, Param, Post, Query, Req, UseGuards } from '@nestjs/common';
import { OperatorAuthGuard, OperatorRequest } from '../operators/operator-auth.guard';
import { Actor } from '../operators/operators.service';
import { RequirePermission } from '../operators/permissions';
import { BankImportsService } from './bank-imports.service';

const actorOf = (req: OperatorRequest): Actor => ({ id: req.operator!.id, ip: req.ip });

// Every route must declare @RequirePermission (billing-controllers.spec.ts scans for it).
@Controller('admin/v1')
@UseGuards(OperatorAuthGuard)
export class BankImportsController {
  constructor(private readonly imports: BankImportsService) {}

  // Statements carry payer names and accounts of people who are not clients, so reading them needs the same
  // permission as the "Uvoz izvoda" sidebar entry (invoice.write), not client.read.
  @Get('bank-imports')
  @RequirePermission('invoice.write')
  list(@Query() query: Record<string, unknown>) {
    return this.imports.list(query);
  }

  @Post('bank-imports')
  @HttpCode(201)
  @RequirePermission('invoice.write')
  create(@Body() body: unknown, @Req() req: OperatorRequest) {
    return this.imports.create(body, actorOf(req));
  }

  @Get('bank-imports/:id/lines')
  @RequirePermission('invoice.write')
  lines(@Param('id') id: string, @Query() query: Record<string, unknown>) {
    return this.imports.lines(id, query);
  }

  @Post('bank-imports/:id/lines/:lineId/ignore')
  @HttpCode(200)
  @RequirePermission('invoice.write')
  ignore(@Param('id') id: string, @Param('lineId') lineId: string, @Req() req: OperatorRequest) {
    return this.imports.ignore(id, lineId, actorOf(req));
  }
}
