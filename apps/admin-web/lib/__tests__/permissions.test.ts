import { describe, expect, it } from 'vitest';
import { can } from '@/lib/permissions';

const me = { id: 'o1', email: 'a@b.rs', name: 'A', roles: ['support'], permissions: ['installation.read'] };

describe('can', () => {
  it('is true only for granted permissions', () => {
    expect(can(me, 'installation.read')).toBe(true);
    expect(can(me, 'outbox.manage')).toBe(false);
  });
  it('is false while the operator is not loaded', () => {
    expect(can(undefined, 'installation.read')).toBe(false);
    expect(can(null, 'installation.read')).toBe(false);
  });
});
