import { PATH_METADATA, METHOD_METADATA } from '@nestjs/common/constants';
import { INestApplication, RequestMethod } from '@nestjs/common';
import { ModulesContainer } from '@nestjs/core';
import { AuthController } from '../src/operators/auth.controller';
import { KEY_SCOPES, READ_ONLY_POSTS, ROUTE_SCOPES } from '../src/operators/api-key-scopes';
import { FRESH_TOTP_METADATA, routeHandlers } from '../src/operators/permissions';
import { createTestApp } from './app-harness';

// Reachable without any credential; the guard never runs on it, so a key has nothing to be classified for.
const PUBLIC_ROUTES = new Set([`${AuthController.name}.login`]);

describe('every operator route is classified for automation keys (central scan of the running app)', () => {
  let app: INestApplication;
  beforeAll(async () => {
    ({ app } = await createTestApp());
  });
  afterAll(async () => {
    await app.close();
  });

  interface Route {
    id: string;
    method: number;
    totp: boolean;
  }
  function adminRoutes(): Route[] {
    const out: Route[] = [];
    for (const mod of app.get(ModulesContainer).values()) {
      for (const wrapper of mod.controllers.values()) {
        const ctor = wrapper.metatype as Function | null;
        if (!ctor) continue;
        const path = String(Reflect.getMetadata(PATH_METADATA, ctor) ?? '');
        if (!path.startsWith('admin/v1')) continue;
        for (const [name, fn] of routeHandlers(ctor)) {
          out.push({
            id: `${ctor.name}.${name}`,
            method: Reflect.getMetadata(METHOD_METADATA, fn) as number,
            totp: Reflect.getMetadata(FRESH_TOTP_METADATA, fn) === true,
          });
        }
      }
    }
    return out;
  }

  it('finds the routes (an empty walk would pass vacuously)', () => {
    const ids = adminRoutes().map((r) => r.id);
    expect(ids.length).toBeGreaterThan(60);
    expect(ids).toEqual(
      expect.arrayContaining([
        'ClientsController.create',
        'SubscriptionsController.patch',
        'SubscriptionsExtendController.extend',
        'ApiKeysController.create',
        'PaymentsController.reverse',
        'OperatorsController.create',
      ]),
    );
  });

  it('no route is missing from ROUTE_SCOPES (a new route needs a classification)', () => {
    const missing = adminRoutes()
      .map((r) => r.id)
      .filter((id) => !PUBLIC_ROUTES.has(id) && ROUTE_SCOPES[id] === undefined);
    expect(missing).toEqual([]);
  });

  it('ROUTE_SCOPES lists no route that does not exist, and none that is public', () => {
    const ids = new Set(adminRoutes().map((r) => r.id));
    const stale = Object.keys(ROUTE_SCOPES).filter((id) => !ids.has(id) || PUBLIC_ROUTES.has(id));
    expect(stale).toEqual([]);
  });

  it('only a GET (or a listed read-only POST) is read; nothing else is classed read', () => {
    const wrong = adminRoutes()
      .filter((r) => ROUTE_SCOPES[r.id] === 'read' && r.method !== RequestMethod.GET && !READ_ONLY_POSTS.includes(r.id))
      .map((r) => r.id);
    expect(wrong).toEqual([]);
    // And a GET is never more than read, except where it is closed to keys altogether.
    const getsAbove = adminRoutes()
      .filter((r) => r.method === RequestMethod.GET && !['read', 'session_only'].includes(ROUTE_SCOPES[r.id] ?? 'read'))
      .map((r) => r.id);
    expect(getsAbove).toEqual([]);
  });

  it('every route that asks for a fresh TOTP is sensitive or closed to keys', () => {
    const weak = adminRoutes()
      .filter((r) => r.totp && !['sensitive', 'session_only'].includes(ROUTE_SCOPES[r.id] ?? ''))
      .map((r) => r.id);
    expect(weak).toEqual([]);
    expect(adminRoutes().filter((r) => r.totp).length).toBeGreaterThan(8);
  });

  it('every classification is a known value, and the key routes are session_only', () => {
    const known = new Set<string>([...KEY_SCOPES, 'session_only']);
    expect(Object.entries(ROUTE_SCOPES).filter(([, v]) => !known.has(v))).toEqual([]);
    for (const id of ['ApiKeysController.create', 'ApiKeysController.list', 'ApiKeysController.revoke', 'AuthController.refresh', 'AuthController.logout']) {
      expect(ROUTE_SCOPES[id]).toBe('session_only');
    }
  });

  it('what costs money, changes who may act, or hands out a credential is sensitive', () => {
    for (const id of [
      'PlansController.create',
      'PlansController.patch',
      'SubscriptionsController.create',
      'SubscriptionsController.patch',
      'SubscriptionsExtendController.extend',
      'InstallationsRevokeController.revoke',
      'InstallationsAdminController.create',
      'OwnerInviteController.issue',
      'ServiceTokensController.create',
      'ServiceTokensController.revoke',
      'KeysAdminController.rotate',
      'KeysAdminController.revoke',
      'OperatorsController.create',
      'OperatorsController.patch',
      'OutboxController.discard',
      'ProductsController.patch',
      'ClientsController.create',
      'ClientsController.patch',
      'InvoiceDeliveryController.retry',
      'BankImportsController.ignore',
      'InvoicesController.create',
      'InvoicesController.void',
      'CreditNotesController.create',
      'PaymentsController.post',
      'PaymentsController.allocate',
      'PaymentsController.reverse',
      'BankLinePostingController.postLine',
      'BankLinePostingController.postExact',
      // They decide which software version runs at the customer.
      'ReleasesAdminController.setTarget',
      'ReleasesAdminController.clearTarget',
      'InstallationChannelController.setChannel',
    ]) {
      expect({ id, scope: ROUTE_SCOPES[id] }).toEqual({ id, scope: 'sensitive' });
    }
  });
});
