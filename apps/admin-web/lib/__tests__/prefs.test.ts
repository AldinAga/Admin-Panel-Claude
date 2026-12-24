import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { formatDate } from '@/lib/format';
import { formatMoney, toMinor } from '@/lib/money';
import { DEFAULT_PREFS, PREPAINT_SCRIPT, getPrefs, setPrefs, withPageSize } from '@/lib/prefs';

afterEach(() => {
  setPrefs('reset');
  window.localStorage.clear();
});

describe('personal settings', () => {
  it('starts from the defaults and drops unknown or broken stored values', () => {
    expect(getPrefs()).toEqual(DEFAULT_PREFS);
    window.localStorage.setItem('ap_prefs', '{"accent":"pink","pageSize":"9999","menu":"narrow","hiddenNav":["/audit",7]}');
    expect(getPrefs()).toEqual({ ...DEFAULT_PREFS, menu: 'narrow', hiddenNav: ['/audit'] });
    window.localStorage.setItem('ap_prefs', 'not json');
    expect(getPrefs()).toEqual(DEFAULT_PREFS);
  });

  it('saves a change, marks <html>, and the pre-paint script restores it after a reload', () => {
    setPrefs({ accent: 'blue' });
    expect(document.documentElement.dataset.accent).toBe('blue');
    delete document.documentElement.dataset.accent;
    new Function(PREPAINT_SCRIPT)();
    expect(document.documentElement.dataset.accent).toBe('blue');
  });

  it('adds a list limit only when the page size differs from the default', () => {
    expect(withPageSize(new URLSearchParams()).toString()).toBe('');
    setPrefs({ pageSize: '100' });
    expect(withPageSize(new URLSearchParams()).toString()).toBe('limit=100');
    // The billing lists default to 25, so the chosen 50 has to be sent to them.
    setPrefs({ pageSize: '50' });
    expect(withPageSize(new URLSearchParams(), '25').toString()).toBe('limit=50');
    // 200 was offered once; the billing lists cannot honour it.
    window.localStorage.setItem('ap_prefs', '{"pageSize":"200"}');
    expect(getPrefs().pageSize).toBe('50');
  });

  it('formats dates and amounts the chosen way, and a copied amount still parses', () => {
    expect(formatDate('2026-12-31')).toBe('31.12.2026');
    setPrefs({ dateFormat: 'iso', thousands: 'space' });
    expect(formatDate('2026-12-31')).toBe('2026-12-31');
    const shown = formatMoney(123456700, 'RSD');
    expect(shown).toBe('1 234 567,00 RSD');
    expect(toMinor(shown.replace(' RSD', ''))).toBe(123456700);
    for (const broken of ['12\u00a034,00', '1\u00a02345', '1234\u00a0567']) expect(() => toMinor(broken)).toThrow();
  });
});

describe('accent colours stay readable (WCAG AA)', () => {
  const css = readFileSync(resolve(__dirname, '../../app/globals.css'), 'utf8');
  const lum = (hex: string) => {
    const [r, g, b] = [1, 3, 5].map((i) => {
      const c = parseInt(hex.slice(i, i + 2), 16) / 255;
      return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
  };
  const ratio = (a: string, b: string) => {
    const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
    return (hi! + 0.05) / (lo! + 0.05);
  };

  for (const accent of ['blue', 'green', 'violet']) {
    // Two blocks per accent: light first, then the one inside the dark media query.
    const blocks = [...css.matchAll(new RegExp(`:root\\[data-accent='${accent}'\\] \\{([^}]*)\\}`, 'g'))].map((m) => m[1]!);
    it.each([
      ['light', 0, { surface: '#ffffff', bg: '#f5f4f0', text: '#0b1a24' }],
      ['dark', 1, { surface: '#0c2130', bg: '#061720', text: '#eef4f8' }],
    ] as const)(`${accent}, %s`, (_scheme, at, base) => {
      const token = (name: string) => new RegExp(`--${name}: (#[0-9a-f]{6});`).exec(blocks[at]!)![1]!;
      expect(ratio(token('on-primary'), token('primary'))).toBeGreaterThanOrEqual(4.5);
      expect(ratio(token('on-primary'), token('primary-hover'))).toBeGreaterThanOrEqual(4.5);
      expect(ratio(token('link'), base.surface)).toBeGreaterThanOrEqual(4.5);
      expect(ratio(token('link'), base.bg)).toBeGreaterThanOrEqual(4.5);
      expect(ratio(token('link'), token('primary-soft'))).toBeGreaterThanOrEqual(4.5);
      expect(ratio(base.text, token('primary-soft'))).toBeGreaterThanOrEqual(4.5);
    });
  }
});
