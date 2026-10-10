import { Body, Controller, Param, Patch, Post, UseGuards } from '@nestjs/common';
import { OperatorAuthGuard } from './operator-auth.guard';
import { OperatorsService } from './operators.service';
import { RequireFreshTotp, RequirePermission } from './permissions';

// Every route here must declare @RequirePermission (a unit test scans for it)
// and, because they change who can administer the system, @RequireFreshTotp.
@Controller('admin/v1/operators')
@UseGuards(OperatorAuthGuard)
export class OperatorsController {
  constructor(private readonly operators: OperatorsService) {}

  @Post()
  @RequirePermission('operator.manage')
  @RequireFreshTotp()
  create(@Body() body: unknown) {
    return this.operators.create(body);
  }

  @Patch(':id')
  @RequirePermission('operator.manage')
  @RequireFreshTotp()
  patch(@Param('id') id: string, @Body() body: unknown) {
    return this.operators.patch(id, body);
  }
}
