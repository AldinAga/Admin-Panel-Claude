import 'reflect-metadata';
import { Controller, Delete, Get, Post, UseGuards } from '@nestjs/common';
import { OperatorAuthGuard } from './operator-auth.guard';
import { OperatorsController } from './operators.controller';
import { RequirePermission, routesMissingPermission, routesWithoutGuard } from './permissions';

describe('OperatorsController metadata', () => {
  it('has the operator guard and declares a permission on every route', () => {
    expect(routesWithoutGuard(OperatorsController, OperatorAuthGuard)).toEqual([]);
    expect(routesMissingPermission(OperatorsController)).toEqual([]);
  });

  it('actually scans routes (a controller with no routes would pass vacuously)', () => {
    const names = Object.getOwnPropertyNames(OperatorsController.prototype).filter((n) => n !== 'constructor');
    expect(names.length).toBeGreaterThanOrEqual(2);
  });

  describe('the scanner itself', () => {
    @Controller('x')
    class Bad {
      @Get()
      @RequirePermission('client.read')
      ok(): void {}
      @Post()
      forgotten(): void {}
      @Delete()
      alsoForgotten(): void {}
      helper(): void {} // not a route; must not be reported
    }
    @Controller('y')
    @UseGuards(OperatorAuthGuard)
    class Guarded {
      @Get()
      @RequirePermission('client.read')
      ok(): void {}
    }

    it('reports every route lacking a permission, and only those', () => {
      expect(routesMissingPermission(Bad).sort()).toEqual(['alsoForgotten', 'forgotten']);
    });

    it('reports a controller without the guard', () => {
      expect(routesWithoutGuard(Bad, OperatorAuthGuard).sort()).toEqual(['alsoForgotten', 'forgotten', 'ok']);
      expect(routesWithoutGuard(Guarded, OperatorAuthGuard)).toEqual([]);
    });
  });
});
