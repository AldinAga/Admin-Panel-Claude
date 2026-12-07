import { Body, Controller, HttpCode, Inject, Param, Post, Req, UseGuards } from '@nestjs/common';
import { DB, Db } from '../db/database.module';
import { OperatorAuthGuard, OperatorRequest } from '../operators/operator-auth.guard';
import { Actor } from '../operators/operators.service';
import { RequirePermission } from '../operators/permissions';
import type { DeliveryChannel } from './billing-state';
import { retryDelivery } from './delivery';
import { InvoicesService } from './invoices.service';

const actorOf = (req: OperatorRequest): Actor => ({ id: req.operator!.id, ip: req.ip });

// Every route must declare @RequirePermission (a unit test scans for it).
@Controller('admin/v1')
@UseGuards(OperatorAuthGuard)
export class InvoiceDeliveryController {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly invoices: InvoicesService,
  ) {}

  @Post('invoices/:id/retry-delivery')
  @HttpCode(200)
  @RequirePermission('invoice.write')
  async retry(@Param('id') id: string, @Body() body: { channel?: DeliveryChannel; confirmDuplicateRisk?: boolean } | undefined, @Req() req: OperatorRequest) {
    await retryDelivery(this.db, id, body?.channel as DeliveryChannel, actorOf(req), body?.confirmDuplicateRisk);
    return this.invoices.get(id);
  }
}
