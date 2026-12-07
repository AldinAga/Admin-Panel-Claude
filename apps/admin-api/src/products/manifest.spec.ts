import { compareVersions, parseMetricTypes, validateManifest } from './manifest';

const product = { defaultExpiryMode: 'hard_lock' };
const mod = (key: string, extra: Record<string, unknown> = {}) => ({
  key,
  name: key,
  depends_on: [],
  core: false,
  remote_toggle: false,
  required_by_profile: [],
  ...extra,
});
const valid = (over: Record<string, unknown> = {}) => ({
  version: '1.0.0',
  modules: [mod('hotel.core', { core: true }), mod('hotel.website', { depends_on: ['hotel.core'] })],
  limit_types: [{ key: 'rooms', name: 'Sobe', unit: 'rooms' }],
  metric_types: [{ key: 'bookings', name: 'Rezervacije', type: 'number', unit: 'count' }],
  expiry_modes: ['hard_lock', 'safe_mode'],
  ...over,
});
const problemsOf = (input: unknown): string[] => {
  const r = validateManifest(input, product);
  if (r.ok) throw new Error('expected problems, manifest was accepted');
  return r.problems;
};

describe('validateManifest', () => {
  it('accepts a valid manifest and returns it normalised', () => {
    const r = validateManifest(valid(), product);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.manifest.modules.map((m) => m.key)).toEqual(['hotel.core', 'hotel.website']);
      expect(r.manifest.modules[1].depends_on).toEqual(['hotel.core']);
    }
  });

  it('fills the optional list fields with defaults', () => {
    const r = validateManifest(
      { version: '2.0.0', modules: [{ key: 'hotel.core', name: 'Jezgro' }], expiry_modes: ['hard_lock'] },
      product,
    );
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.manifest.modules[0]).toMatchObject({ depends_on: [], core: false, remote_toggle: false, required_by_profile: [] });
      expect(r.manifest.limit_types).toEqual([]);
    }
  });

  it('rejects a dependency cycle a -> b -> a with a problem naming both keys', () => {
    const p = problemsOf(valid({ modules: [mod('mod.a', { depends_on: ['mod.b'] }), mod('mod.b', { depends_on: ['mod.a'] })] }));
    const cycle = p.filter((x) => x.includes('mod.a') && x.includes('mod.b'));
    expect(cycle).toHaveLength(1);
  });

  it('rejects a module depending on itself', () => {
    const p = problemsOf(valid({ modules: [mod('mod.a', { depends_on: ['mod.a'] })] }));
    expect(p.some((x) => x.includes('mod.a'))).toBe(true);
  });

  // Ruling R19: versions are ordered, so they must be comparable.
  it.each(['0.0.1', '1.0.0', '10.20.30', '999999999.0.0'])('accepts the semver version %p', (version) => {
    expect(validateManifest(valid({ version }), product).ok).toBe(true);
  });

  it.each(['1', '1.0', '1.0.0.0', '1.0.0-beta', '1.0.0+build', 'v1.0.0', '01.0.0', '1.00.0', '-1.0.0', '1.a.0', ' 1.0.0', ''])(
    'rejects the non-semver version %p with a problem naming "version"',
    (version) => {
      const p = problemsOf(valid({ version }));
      expect(p).toHaveLength(1);
      expect(p[0]).toContain('version');
      expect(p[0]).toContain('x.y.z');
    },
  );

  it('compares versions numerically, not as text', () => {
    expect(compareVersions('1.10.0', '1.9.0')).toBeGreaterThan(0);
    expect(compareVersions('1.9.0', '1.10.0')).toBeLessThan(0);
    expect(compareVersions('2.0.0', '1.99.99')).toBeGreaterThan(0);
    expect(compareVersions('1.2.3', '1.2.3')).toBe(0);
    expect(compareVersions('1.0.10', '1.0.9')).toBeGreaterThan(0);
  });

  it('rejects a dependency that does not exist in the manifest, naming both keys', () => {
    const p = problemsOf(valid({ modules: [mod('mod.a', { depends_on: ['mod.missing'] })] }));
    expect(p).toHaveLength(1);
    expect(p[0]).toContain('mod.a');
    expect(p[0]).toContain('mod.missing');
  });

  it('rejects a core module depending on a non-core module', () => {
    const p = problemsOf(valid({ modules: [mod('mod.a', { core: true, depends_on: ['mod.b'] }), mod('mod.b')] }));
    expect(p).toHaveLength(1);
    expect(p[0]).toContain('mod.a');
    expect(p[0]).toContain('mod.b');
  });

  it('allows a core module to depend on another core module', () => {
    const r = validateManifest(
      valid({ modules: [mod('mod.a', { core: true, depends_on: ['mod.b'] }), mod('mod.b', { core: true })] }),
      product,
    );
    expect(r.ok).toBe(true);
  });

  it('rejects malformed and duplicate module and limit keys', () => {
    const p = problemsOf(
      valid({
        modules: [mod('Bad Key'), mod('mod.a'), mod('mod.a')],
        limit_types: [{ key: '1x', name: 'X', unit: 'u' }, { key: 'ok', name: 'A', unit: 'u' }, { key: 'ok', name: 'B', unit: 'u' }],
      }),
    );
    expect(p.some((x) => x.includes('Bad Key'))).toBe(true);
    expect(p.some((x) => x.includes('mod.a') && /dupl|više puta/i.test(x))).toBe(true);
    expect(p.some((x) => x.includes('1x'))).toBe(true);
    expect(p.some((x) => x.includes('"ok"') && /dupl|više puta/i.test(x))).toBe(true);
  });

  it('requires expiry_modes to be non-empty and to contain the product default', () => {
    expect(problemsOf(valid({ expiry_modes: [] })).length).toBeGreaterThan(0);
    const p = problemsOf(valid({ expiry_modes: ['safe_mode'] }));
    expect(p.some((x) => x.includes('hard_lock'))).toBe(true);
    expect(problemsOf(valid({ expiry_modes: ['hard_lock', 'bogus'] })).some((x) => x.includes('bogus'))).toBe(true);
  });

  it('returns ALL problems, not just the first', () => {
    const p = problemsOf({
      version: '',
      modules: [mod('mod.a', { depends_on: ['nope'] }), mod('BAD'), mod('mod.c', { core: true, depends_on: ['mod.a'] })],
      expiry_modes: [],
    });
    expect(p.length).toBeGreaterThanOrEqual(5);
  });

  it.each([[null], ['x'], [[]], [42]])('rejects a non-object body (%p)', (input) => {
    expect(problemsOf(input).length).toBeGreaterThan(0);
  });

  it('rejects wrong field types and unknown fields', () => {
    const p = problemsOf(valid({ modules: [mod('mod.a', { core: 'yes', depends_on: 'mod.b', extra: 1 })], surprise: true }));
    expect(p.some((x) => x.includes('mod.a') && x.includes('core'))).toBe(true);
    expect(p.some((x) => x.includes('mod.a') && x.includes('depends_on'))).toBe(true);
    expect(p.some((x) => x.includes('extra'))).toBe(true);
    expect(p.some((x) => x.includes('surprise'))).toBe(true);
  });

  describe('metric types (D2)', () => {
    const withMetric = (m: Record<string, unknown>) => valid({ metric_types: [m] });

    it('refuses a metric type without "type"', () => {
      const p = problemsOf(withMetric({ key: 'bookings', name: 'Rezervacije', unit: 'count' }));
      expect(p.some((x) => x.includes('bookings') && x.includes('type'))).toBe(true);
    });

    it('refuses an unknown value type', () => {
      expect(problemsOf(withMetric({ key: 'bookings', name: 'R', type: 'float' })).some((x) => x.includes('bookings'))).toBe(true);
    });

    it('refuses warnAbove and warnBelow on a string or boolean type, and non-numeric thresholds', () => {
      expect(problemsOf(withMetric({ key: 'mode', name: 'M', type: 'string', warnAbove: 3 })).some((x) => x.includes('warnAbove'))).toBe(true);
      expect(problemsOf(withMetric({ key: 'mode', name: 'M', type: 'boolean', warnBelow: 1 })).some((x) => x.includes('warnBelow'))).toBe(true);
      expect(problemsOf(withMetric({ key: 'orders', name: 'O', type: 'number', warnAbove: '3' })).some((x) => x.includes('warnAbove'))).toBe(true);
    });

    it('accepts a metric type without a unit and keeps thresholds on a number', () => {
      const r = validateManifest(withMetric({ key: 'orders_open', name: 'Otvorene porudžbine', type: 'number', warnAbove: 50, warnBelow: 0 }), product);
      expect(r.ok).toBe(true);
      if (r.ok) expect(r.manifest.metric_types).toEqual([{ key: 'orders_open', name: 'Otvorene porudžbine', type: 'number', warnAbove: 50, warnBelow: 0 }]);
    });

    it('reads a stored metric type without "type" as a number (parseMetricTypes, lenient)', () => {
      expect(parseMetricTypes([{ key: 'bookings', name: 'R', unit: 'count' }], [], true)).toEqual([
        { key: 'bookings', name: 'R', type: 'number', unit: 'count' },
      ]);
    });

    it('leaves limit types unchanged: unit still required, no type field', () => {
      expect(problemsOf(valid({ limit_types: [{ key: 'rooms', name: 'Sobe' }] })).some((x) => x.includes('rooms') && x.includes('unit'))).toBe(true);
      expect(problemsOf(valid({ limit_types: [{ key: 'rooms', name: 'Sobe', unit: 'rooms', type: 'number' }] })).some((x) => x.includes('rooms'))).toBe(true);
    });
  });
});
