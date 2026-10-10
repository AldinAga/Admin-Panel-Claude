import { Body, Controller, Param, Patch, Post, Req, UseGuards } from '@nestjs/common';
import { OperatorAuthGuard, OperatorRequest } from './operator-auth.guard';
import { Actor, OperatorsService } from './operators.service';
import { RequireFreshTotp, RequirePermission } from './permissions';

// The guard has already authenticated the request, so operator is always set.
const actorOf = (req: OperatorRequest): Actor => ({ id: req.operator!.id, ip: req.ip });

// Every route here must declare @RequirePermission (a unit test scans for it)
// and, because they change who can administer the system, @RequireFreshTotp.
@Controller('admin/v1/operators')
@UseGuards(OperatorAuthGuard)
export class OperatorsController {
  constructor(private readonly operators: OperatorsService) {}

  @Post()
  @RequirePermission('operator.manage')
  @RequireFreshTotp()
  create(@Body() body: unknown, @Req() req: OperatorRequest) {
    return this.operators.create(body, actorOf(req));
  }

  @Patch(':id')
  @RequirePermission('operator.manage')
  @RequireFreshTotp()
  patch(@Param('id') id: string, @Body() body: unknown, @Req() req: OperatorRequest) {
    return this.operators.patch(id, body, actorOf(req));
  }
}
