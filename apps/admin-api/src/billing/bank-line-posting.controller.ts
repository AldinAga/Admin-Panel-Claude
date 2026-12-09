import { Body, Controller, HttpCode, Param, Post, Query, Req, UseGuards } from '@nestjs/common';
import { OperatorAuthGuard, OperatorRequest } from '../operators/operator-auth.guard';
import { Actor } from '../operators/operators.service';
import { RequirePermission } from '../operators/permissions';
import { PaymentsService } from './payments.service';

const actorOf = (req: OperatorRequest): Actor => ({ id: req.operator!.id, ip: req.ip });

// Posting a bank line creates a payment, so it lives with the payments service (lane payments),
// while the import and its line list belong to BankImportsController (lane bankimport).
// Every route must declare @RequirePermission (billing-controllers.spec.ts scans for it).
@Controller('admin/v1')
@UseGuards(OperatorAuthGuard)
export class BankLinePostingController {
  constructor(private readonly payments: PaymentsService) {}

  @Post('bank-imports/:id/lines/:lineId/post')
  @HttpCode(201)
  @RequirePermission('invoice.write')
  postLine(@Param('id') id: string, @Param('lineId') lineId: string, @Body() body: unknown, @Req() req: OperatorRequest) {
    return this.payments.postBankLine(id, lineId, body, actorOf(req));
  }

  @Post('bank-imports/:id/post-exact')
  @HttpCode(200)
  @RequirePermission('invoice.write')
  postExact(@Param('id') id: string, @Query('after') after: unknown, @Req() req: OperatorRequest) {
    return this.payments.postExact(id, actorOf(req), after);
  }
}
