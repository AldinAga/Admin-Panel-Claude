import type { Me } from '@/lib/schemas';

/**
 * UI-side permission check. It only decides what to show: admin-api stays the
 * source of truth and answers 403 regardless. Permission strings come from the
 * API (e.g. `outbox.manage`), so they are plain strings here, not a closed union.
 */
export function can(me: Pick<Me, 'permissions'> | null | undefined, permission: string): boolean {
  return !!me && me.permissions.includes(permission);
}
