import { computeEntitlements, storedEffectiveModules, EntitlementInput, LimitTypeRow, ProductModuleRow } from './entitlements';

const mod = (key: string, o: Partial<ProductModuleRow> = {}): ProductModuleRow => ({
  key,
  dependsOn: [],
  core: false,
  deprecated: false,
  ...o,
});

const MODULES: ProductModuleRow[] = [
  mod('hotel.core', { core: true }),
  mod('hotel.booking_engine'),
  mod('hotel.website', { dependsOn: ['hotel.booking_engine'] }),
  mod('hotel.reports'),
  mod('hotel.legacy_export', { deprecated: true }),
];
const LIMIT_TYPES: LimitTypeRow[] = [
  { key: 'rooms', deprecated: false },
  { key: 'users', deprecated: false },
  { key: 'old_seats', deprecated: true },
];

function input(o: Partial<EntitlementInput> = {}): EntitlementInput {
  return {
    modules: MODULES,
    limitTypes: LIMIT_TYPES,
    plan: { modules: [], limits: {} },
    extraModules: [],
    removedModules: [],
    limitOverrides: {},
    ...o,
  };
}

describe('computeEntitlements', () => {
  describe('modules', () => {
    it('always includes core modules, even when the plan lists none', () => {
      const r = computeEntitlements(input());
      expect(r).toMatchObject({ ok: true, modules: ['hotel.core'] });
    });

    it('is (plan U extra U core) minus removed, sorted', () => {
      const r = computeEntitlements(
        input({
          plan: { modules: ['hotel.reports', 'hotel.booking_engine'], limits: {} },
          extraModules: ['hotel.website'],
          removedModules: ['hotel.reports'],
        }),
      );
      expect(r).toMatchObject({ ok: true, modules: ['hotel.booking_engine', 'hotel.core', 'hotel.website'] });
    });

    it('website without booking_engine -> module_dependency naming both keys', () => {
      const r = computeEntitlements(input({ plan: { modules: ['hotel.website'], limits: {} } }));
      expect(r.ok).toBe(false);
      if (r.ok) return;
      expect(r.code).toBe('module_dependency');
      expect(r.detail).toContain('hotel.website');
      expect(r.detail).toContain('hotel.booking_engine');
    });

    it('removing the module another included module depends on -> module_dependency', () => {
      const r = computeEntitlements(
        input({ plan: { modules: ['hotel.booking_engine', 'hotel.website'], limits: {} }, removedModules: ['hotel.booking_engine'] }),
      );
      expect(r).toMatchObject({ ok: false, code: 'module_dependency' });
    });

    it('removing the dependent too is fine', () => {
      const r = computeEntitlements(
        input({
          plan: { modules: ['hotel.booking_engine', 'hotel.website'], limits: {} },
          removedModules: ['hotel.booking_engine', 'hotel.website'],
        }),
      );
      expect(r).toMatchObject({ ok: true, modules: ['hotel.core'] });
    });

    it('a dependency on a key that is not in the catalogue is a module_dependency, not a pass', () => {
      const r = computeEntitlements(
        input({ modules: [...MODULES, mod('hotel.odd', { dependsOn: ['hotel.ghost'] })], plan: { modules: ['hotel.odd'], limits: {} } }),
      );
      expect(r).toMatchObject({ ok: false, code: 'module_dependency' });
    });

    it('removing a core module -> core_module_removed', () => {
      const r = computeEntitlements(input({ removedModules: ['hotel.core'] }));
      expect(r).toMatchObject({ ok: false, code: 'core_module_removed' });
    });

    it('an unknown module in plan, extra or removed -> unknown_module', () => {
      for (const patch of [
        { plan: { modules: ['nope'], limits: {} } },
        { extraModules: ['nope'] },
        { removedModules: ['nope'] },
      ]) {
        const r = computeEntitlements(input(patch));
        expect(r).toMatchObject({ ok: false, code: 'unknown_module' });
      }
    });

    it('ADDING a deprecated module (via plan or extra) -> unknown_module', () => {
      expect(computeEntitlements(input({ plan: { modules: ['hotel.legacy_export'], limits: {} } }))).toMatchObject({
        ok: false,
        code: 'unknown_module',
      });
      expect(computeEntitlements(input({ extraModules: ['hotel.legacy_export'] }))).toMatchObject({
        ok: false,
        code: 'unknown_module',
      });
    });

    it('a deprecated module already present stays allowed; only a different deprecated one is refused', () => {
      const previous = { modules: ['hotel.legacy_export'], limitKeys: [] };
      const kept = computeEntitlements(input({ plan: { modules: ['hotel.legacy_export'], limits: {} }, previous }));
      expect(kept).toMatchObject({ ok: true, modules: ['hotel.core', 'hotel.legacy_export'] });
      const other = computeEntitlements(
        input({ modules: [...MODULES, mod('hotel.legacy_2', { deprecated: true })], extraModules: ['hotel.legacy_2'], previous }),
      );
      expect(other).toMatchObject({ ok: false, code: 'unknown_module' });
    });

    it('a deprecated module can always be REMOVED', () => {
      const r = computeEntitlements(
        input({ plan: { modules: ['hotel.legacy_export'], limits: {} }, removedModules: ['hotel.legacy_export'], previous: { modules: ['hotel.legacy_export'], limitKeys: [] } }),
      );
      expect(r).toMatchObject({ ok: true, modules: ['hotel.core'] });
    });
  });

  describe('dependencies and retired modules (stored state)', () => {
    const chain = [mod('c'), mod('b', { dependsOn: ['c'] }), mod('a', { dependsOn: ['b'] })];

    it('A -> B -> C is checked at every link', () => {
      const base = { modules: chain, limitTypes: [], limitOverrides: {}, extraModules: [], removedModules: [] };
      expect(computeEntitlements({ ...base, plan: { modules: ['a', 'b', 'c'], limits: {} } })).toMatchObject({ ok: true });
      const noC = computeEntitlements({ ...base, plan: { modules: ['a', 'b'], limits: {} } });
      expect(noC).toMatchObject({ ok: false, code: 'module_dependency' });
      expect(!noC.ok && noC.detail).toContain('"b" zahteva modul "c"');
      const onlyA = computeEntitlements({ ...base, plan: { modules: ['a'], limits: {} } });
      expect(onlyA).toMatchObject({ ok: false, code: 'module_dependency' });
      expect(!onlyA.ok && onlyA.detail).toContain('"a" zahteva modul "b"');
      // Dropping the middle link breaks the top one even though C is present.
      const noB = computeEntitlements({ ...base, plan: { modules: ['a', 'c'], limits: {} } });
      expect(noB).toMatchObject({ ok: false, code: 'module_dependency' });
    });

    it('storedEffectiveModules is (plan U extra U core) minus removed', () => {
      expect(storedEffectiveModules(MODULES, ['hotel.reports'], ['hotel.legacy'], ['hotel.reports'])).toEqual(['hotel.core', 'hotel.legacy'].sort());
    });

    it('a deprecated module the subscription REMOVED cannot be un-removed or re-added as extra', () => {
      const previous = { modules: storedEffectiveModules(MODULES, ['hotel.legacy_export'], [], ['hotel.legacy_export']), limitKeys: [] };
      expect(previous.modules).toEqual(['hotel.core']);
      const unremove = computeEntitlements(input({ plan: { modules: ['hotel.legacy_export'], limits: {} }, removedModules: [], previous }));
      expect(unremove).toMatchObject({ ok: false, code: 'unknown_module' });
      const readd = computeEntitlements(input({ extraModules: ['hotel.legacy_export'], removedModules: [], previous }));
      expect(readd).toMatchObject({ ok: false, code: 'unknown_module' });
      // While it stays removed the stored state is still valid.
      const stays = computeEntitlements(input({ plan: { modules: ['hotel.legacy_export'], limits: {} }, removedModules: ['hotel.legacy_export'], previous }));
      expect(stays).toMatchObject({ ok: true, modules: ['hotel.core'] });
    });
  });

  describe('limits', () => {
    it('installations is always present and defaults to 1', () => {
      expect(computeEntitlements(input())).toMatchObject({ ok: true, limits: { installations: 1 } });
    });

    it('plan limits come through, overrides win key by key, null means unlimited', () => {
      const r = computeEntitlements(
        input({
          plan: { modules: [], limits: { rooms: 10, users: 5, installations: 2 } },
          limitOverrides: { rooms: 25, users: null },
        }),
      );
      expect(r).toEqual({ ok: true, modules: ['hotel.core'], limits: { installations: 2, rooms: 25, users: null } });
    });

    it('an override can set installations, including to unlimited', () => {
      const r = computeEntitlements(input({ limitOverrides: { installations: null } }));
      expect(r).toMatchObject({ ok: true, limits: { installations: null } });
    });

    it('an unknown limit key (plan or override) -> unknown_limit', () => {
      expect(computeEntitlements(input({ plan: { modules: [], limits: { seats: 1 } } }))).toMatchObject({ ok: false, code: 'unknown_limit' });
      expect(computeEntitlements(input({ limitOverrides: { seats: 1 } }))).toMatchObject({ ok: false, code: 'unknown_limit' });
    });

    it('__proto__ is just an unknown key, never a prototype write', () => {
      const overrides = JSON.parse('{"__proto__": 5}') as Record<string, number>;
      expect(computeEntitlements(input({ limitOverrides: overrides }))).toMatchObject({ ok: false, code: 'unknown_limit' });
    });

    it('a deprecated limit type can be kept but not added', () => {
      const add = computeEntitlements(input({ limitOverrides: { old_seats: 3 } }));
      expect(add).toMatchObject({ ok: false, code: 'unknown_limit' });
      const keep = computeEntitlements(input({ limitOverrides: { old_seats: 3 }, previous: { modules: [], limitKeys: ['old_seats'] } }));
      expect(keep).toMatchObject({ ok: true, limits: { installations: 1, old_seats: 3 } });
    });

    it.each([[-1], [1.5], [Number.NaN], [Number.MAX_SAFE_INTEGER + 1], ['5' as unknown as number]])(
      'a limit value of %p -> invalid_limit',
      (value) => {
        expect(computeEntitlements(input({ limitOverrides: { rooms: value } }))).toMatchObject({ ok: false, code: 'invalid_limit' });
      },
    );
  });
});
