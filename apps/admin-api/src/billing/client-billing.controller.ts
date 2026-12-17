import { Controller, Get, Param, UseGuards } from '@nestjs/common';
import { OperatorAuthGuard } from '../operators/operator-auth.guard';
import { RequirePermission } from '../operators/permissions';
import { PaymentsService } from './payments.service';

// Every route must declare @RequirePermission (billing-controllers.spec.ts scans for it).
@Controller('admin/v1')
@UseGuards(OperatorAuthGuard)
export class ClientBillingController {
  constructor(private readonly payments: PaymentsService) {}

  @Get('clients/:id/billing-summary')
  @RequirePermission('client.read')
  summary(@Param('id') id: string) {
    return this.payments.billingSummary(id);
  }
}
