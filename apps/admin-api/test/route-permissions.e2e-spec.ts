import { PATH_METADATA } from '@nestjs/common/constants';
import { ModulesContainer } from '@nestjs/core';
import { INestApplication } from '@nestjs/common';
import { OperatorAuthGuard } from '../src/operators/operator-auth.guard';
import { AuthController } from '../src/operators/auth.controller';
import { ANY_SESSION_METADATA, PERMISSION_METADATA, routeHandlers, routesWithoutGuard } from '../src/operators/permissions';
import { createTestApp } from './app-harness';

// Routes deliberately reachable without a session. Each needs a reason here;
// anything else under /admin/v1 must declare @RequirePermission or @AnySession.
const PUBLIC_ROUTES = new Set([
  // Logging in cannot require a session; it has its own throttle guard.
  `${AuthController.name}.login`,
]);

describe('every /admin/v1 route is protected (central scan of the running app)', () => {
  let app: INestApplication;
  beforeAll(async () => {
    ({ app } = await createTestApp());
  });
  afterAll(async () => {
    await app.close();
  });

  function adminControllers(): Array<{ ctor: Function; path: string }> {
    const out: Array<{ ctor: Function; path: string }> = [];
    for (const mod of app.get(ModulesContainer).values()) {
      for (const wrapper of mod.controllers.values()) {
        const ctor = wrapper.metatype as Function | null;
        if (!ctor) continue;
        const path = String(Reflect.getMetadata(PATH_METADATA, ctor) ?? '');
        if (path.startsWith('admin/v1')) out.push({ ctor, path });
      }
    }
    return out;
  }

  it('finds the controllers (an empty walk would pass vacuously)', () => {
    const names = adminControllers().map((c) => c.ctor.name);
    expect(names).toEqual(
      expect.arrayContaining([
        'ClientsController',
        'ProductsController',
        'PlansController',
        'SubscriptionsController',
        'OperatorsController',
        'AuditController',
        'AuthController',
        'KeysAdminController',
        'FleetController',
        'ReleasesAdminController',
        'InstallationChannelController',
        'CrashReportsAdminController',
        'InstallationsAdminController',
        'InstallationsRevokeController',
        'InstallationsReadController',
        'CatalogueController',
        'DashboardController',
        'SubscriptionsReadController',
        'OutboxController',
        'ServiceTokensController',
        'OwnerInviteController',
        'InvoicesController',
        'InvoiceDeliveryController',
        'PaymentsController',
        'BankImportsController',
        'BankLinePostingController',
        'ClientBillingController',
      ]),
    );
  });

  it('the dashboard trends route is part of the scan and needs the same permission as the summary', () => {
    const dashboard = adminControllers().find((c) => c.ctor.name === 'DashboardController')!;
    const handlers = new Map(routeHandlers(dashboard.ctor));
    expect([...handlers.keys()].sort()).toEqual(['backup', 'summary', 'trends']);
    expect(Reflect.getMetadata(PERMISSION_METADATA, handlers.get('trends')!)).toBe(
      Reflect.getMetadata(PERMISSION_METADATA, handlers.get('summary')!),
    );
  });

  it('no route lacks @RequirePermission / @AnySession, and every protected one has the operator guard', () => {
    const missing: string[] = [];
    let routes = 0;
    for (const { ctor } of adminControllers()) {
      for (const [name, fn] of routeHandlers(ctor)) {
        routes++;
        const id = `${ctor.name}.${name}`;
        if (PUBLIC_ROUTES.has(id)) continue;
        const declared =
          Reflect.getMetadata(PERMISSION_METADATA, fn) !== undefined || Reflect.getMetadata(ANY_SESSION_METADATA, fn) === true;
        if (!declared) missing.push(`${id} declares no permission`);
        if (routesWithoutGuard(ctor, OperatorAuthGuard).includes(name)) missing.push(`${id} has no OperatorAuthGuard`);
      }
    }
    expect(routes).toBeGreaterThan(18);
    expect(missing).toEqual([]);
  });
});
