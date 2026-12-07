import { Body, Controller, Get, HttpCode, Param, Post, Query, Req, UseGuards } from '@nestjs/common';
import { OperatorAuthGuard, OperatorRequest } from '../operators/operator-auth.guard';
import { Actor } from '../operators/operators.service';
import { RequirePermission } from '../operators/permissions';
import { BankImportsService } from './bank-imports.service';

const actorOf = (req: OperatorRequest): Actor => ({ id: req.operator!.id, ip: req.ip });

// Every route must declare @RequirePermission (a unit test scans for it).
@Controller('admin/v1')
@UseGuards(OperatorAuthGuard)
export class BankImportsController {
  constructor(private readonly imports: BankImportsService) {}

  @Get('bank-imports')
  @RequirePermission('client.read')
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
  @RequirePermission('client.read')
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
