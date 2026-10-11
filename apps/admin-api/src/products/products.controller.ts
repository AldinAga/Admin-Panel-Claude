import { Body, Controller, Get, Param, Patch, Post, Query, Req, UseGuards } from '@nestjs/common';
import { OperatorAuthGuard, OperatorRequest } from '../operators/operator-auth.guard';
import { Actor } from '../operators/operators.service';
import { RequirePermission } from '../operators/permissions';
import { ProductsService } from './products.service';

const actorOf = (req: OperatorRequest): Actor => ({ id: req.operator!.id, ip: req.ip });

// Every route must declare @RequirePermission (a unit test scans for it).
@Controller('admin/v1/products')
@UseGuards(OperatorAuthGuard)
export class ProductsController {
  constructor(private readonly products: ProductsService) {}

  @Post()
  @RequirePermission('product.write')
  create(@Body() body: unknown, @Req() req: OperatorRequest) {
    return this.products.create(body, actorOf(req));
  }

  @Get()
  @RequirePermission('product.read')
  list(@Query() query: Record<string, unknown>) {
    return this.products.list(query);
  }

  @Get(':id')
  @RequirePermission('product.read')
  get(@Param('id') id: string) {
    return this.products.get(id);
  }

  @Patch(':id')
  @RequirePermission('product.write')
  patch(@Param('id') id: string, @Body() body: unknown, @Req() req: OperatorRequest) {
    return this.products.patch(id, body, actorOf(req));
  }
}
