import { Body, Controller, Get, Param, Patch, Post, Query, Req, UseGuards } from '@nestjs/common';
import { OperatorAuthGuard, OperatorRequest } from '../operators/operator-auth.guard';
import { Actor } from '../operators/operators.service';
import { RequirePermission } from '../operators/permissions';
import { PlansService } from './plans.service';

const actorOf = (req: OperatorRequest): Actor => ({ id: req.operator!.id, ip: req.ip });

// Every route must declare @RequirePermission (a unit test scans for it).
@Controller('admin/v1/products/:productId/plans')
@UseGuards(OperatorAuthGuard)
export class PlansController {
  constructor(private readonly plans: PlansService) {}

  @Post()
  @RequirePermission('plan.write')
  create(@Param('productId') productId: string, @Body() body: unknown, @Req() req: OperatorRequest) {
    return this.plans.create(productId, body, actorOf(req));
  }

  @Get()
  @RequirePermission('plan.read')
  list(@Param('productId') productId: string, @Query() query: Record<string, unknown>) {
    return this.plans.list(productId, query);
  }

  @Get(':id')
  @RequirePermission('plan.read')
  get(@Param('productId') productId: string, @Param('id') id: string) {
    return this.plans.get(productId, id);
  }

  @Patch(':id')
  @RequirePermission('plan.write')
  patch(
    @Param('productId') productId: string,
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: OperatorRequest,
  ) {
    return this.plans.patch(productId, id, body, actorOf(req));
  }
}
