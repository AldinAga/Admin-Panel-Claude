import type { Me } from '@/lib/schemas';

/**
 * UI-side permission check. It only decides what to show: admin-api stays the
 * source of truth and answers 403 regardless. Permission strings come from the
 * API (e.g. `outbox.manage`), so they are plain strings here, not a closed union.
 */
export function hasRole(me: Pick<Me, 'roles'> | null | undefined, role: string): boolean {
  return !!me?.roles?.includes(role);
}

/** Whether a navigation entry is shown to this operator: no gate, the permission it names, or the role it names. */
export function navVisible(me: Pick<Me, 'permissions' | 'roles'> | null | undefined, item: { permission?: string; role?: string }): boolean {
  if (item.permission && !can(me, item.permission)) return false;
  if (item.role && !hasRole(me, item.role)) return false;
  return true;
}

export function can(me: Pick<Me, 'permissions'> | null | undefined, permission: string): boolean {
  return !!me && me.permissions.includes(permission);
}
