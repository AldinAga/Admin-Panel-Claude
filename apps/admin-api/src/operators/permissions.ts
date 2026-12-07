import { SetMetadata } from '@nestjs/common';
import { GUARDS_METADATA, METHOD_METADATA } from '@nestjs/common/constants';

// Mirrors the permission rows seeded by 0001_init.sql. The database is the
// source of truth for who holds what; this list only types the decorator so a
// typo in @RequirePermission is a compile error rather than a route nobody can reach.
export const PERMISSION_KEYS = [
  'client.read',
  'subscription.read',
  'installation.read',
  'product.read',
  'plan.read',
  'audit.read',
  'client.write',
  'subscription.write',
  'installation.create',
  'installation.revoke',
  'product.write',
  'plan.write',
  'service_token.manage',
  'key.rotate',
  'operator.manage',
  'outbox.manage',
  'release.target',
  'invoice.write',
] as const;
export type PermissionKey = (typeof PERMISSION_KEYS)[number];

export const PERMISSION_METADATA = 'admin:permission';
export const ANY_SESSION_METADATA = 'admin:any-session';
export const FRESH_TOTP_METADATA = 'admin:fresh-totp';

export const RequirePermission = (key: PermissionKey) => SetMetadata(PERMISSION_METADATA, key);

// For routes every signed-in operator may call whatever their roles (/me,
// /logout). Explicit on purpose: the guard denies a route that declares neither
// this nor a permission, so forgetting a decorator fails closed.
export const AnySession = () => SetMetadata(ANY_SESSION_METADATA, true);

// Re-proves possession of the second factor for this one request (header X-TOTP).
export const RequireFreshTotp = () => SetMetadata(FRESH_TOTP_METADATA, true);

type Ctor = { prototype: object };

export function routeHandlers(controller: Ctor): Array<[string, Function]> {
  const proto = controller.prototype as Record<string, unknown>;
  return Object.getOwnPropertyNames(proto)
    .filter((name) => name !== 'constructor')
    .map((name): [string, unknown] => [name, proto[name]])
    .filter((entry): entry is [string, Function] => {
      const fn = entry[1];
      return typeof fn === 'function' && Reflect.getMetadata(METHOD_METADATA, fn) !== undefined;
    });
}

// Names of HTTP routes on `controller` that declare no @RequirePermission.
// Used by a unit test so a new route cannot ship unprotected unnoticed.
export function routesMissingPermission(controller: Ctor): string[] {
  return routeHandlers(controller)
    .filter(([, fn]) => Reflect.getMetadata(PERMISSION_METADATA, fn) === undefined)
    .map(([name]) => name);
}

// Names of HTTP routes with `guard` neither on the class nor on the method.
export function routesWithoutGuard(controller: Ctor, guard: Function): string[] {
  const onClass: unknown[] = Reflect.getMetadata(GUARDS_METADATA, controller) ?? [];
  return routeHandlers(controller)
    .filter(([, fn]) => {
      const onMethod: unknown[] = Reflect.getMetadata(GUARDS_METADATA, fn) ?? [];
      return !onClass.includes(guard) && !onMethod.includes(guard);
    })
    .map(([name]) => name);
}
