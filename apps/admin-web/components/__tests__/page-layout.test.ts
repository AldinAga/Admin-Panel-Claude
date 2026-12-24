import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Review Focus 3 as a stylesheet contract. jsdom computes no layout, so these read globals.css: they fail if the rule
 * that keeps a phone usable is deleted or renamed. The browser screenshots at 375 px are the other half of the evidence.
 */
const css = readFileSync(resolve(__dirname, '../../app/globals.css'), 'utf8');

/** The declaration block of the first rule `selector { ... }`. */
function rule(selector: string): string {
  const start = css.indexOf(`${selector} {`);
  if (start < 0) return '';
  return css.slice(start, css.indexOf('}', start));
}
/** The text of the `@media (max-width: 899px)` block that declares `marker`. */
function phoneBlock(marker: string): string {
  let at = css.indexOf('@media (max-width: 899px) {');
  while (at >= 0) {
    const end = css.indexOf('\n}\n', at);
    const body = css.slice(at, end);
    if (body.includes(marker)) return body;
    at = css.indexOf('@media (max-width: 899px) {', at + 1);
  }
  return '';
}

describe('phone layout (375 px)', () => {
  it('turns the pill navigation into an off-canvas, hidden drawer', () => {
    const phone = phoneBlock('.shell-side');
    expect(phone).toMatch(/\.shell-side \{[^}]*position: fixed/);
    expect(phone).toMatch(/\.shell-side \{[^}]*visibility: hidden/);
    expect(phone).toMatch(/\.shell-side \{[^}]*translateX\(-100%\)/);
  });

  it('lets the top bar wrap and the search take its own row, with no horizontal overflow from the shell', () => {
    expect(rule('.topbar')).toMatch(/max-width: 1440px/);
    expect(phoneBlock('.search-pill')).toMatch(/\.search-pill \{[^}]*flex-basis: 100%/);
    expect(rule('.shell-main')).toMatch(/min-width: 0/);
    expect(css).toMatch(/body \{[^}]*overflow-x: clip/);
  });

  it('lets a table scroll inside its own card instead of widening the page', () => {
    expect(rule('.data-scroll')).toMatch(/overflow-x: auto/);
    // A floor on the table width is what turns "squeezed and wrapped" into "scrolls".
    expect(rule('.data-table')).toMatch(/min-width: \d+px/);
    expect(rule('.table-card')).toMatch(/min-width: 0/);
    expect(rule('.page > *')).toMatch(/min-width: 0/);
  });

  it('keeps room under the content for the floating dock, at desktop and on the phone', () => {
    // padding: top right bottom left, so the bottom is the third value.
    // The phone value is calc(120px + env(safe-area-inset-bottom)); the floor is the px part.
    const bottom = (decl: string) =>
      Number(/(\d+)px(?: \+ env\(safe-area-inset-bottom\)\))? max\(\d+px, env\(safe-area-inset-left\)\)/.exec(decl)?.[1]);
    const desktop = bottom(rule('.shell-content'));
    expect(desktop).toBeGreaterThanOrEqual(100);
    const phone = bottom(/\.shell-content \{[^}]*\}/.exec(phoneBlock('.shell-content'))?.[0] ?? '');
    // The phone dock is full width; the padding may not shrink below the desktop one.
    expect(phone).toBeGreaterThanOrEqual(desktop);
    // Scrolling or focusing the last row must also stop above the fixed dock.
    expect(css).toMatch(/html \{[^}]*scroll-padding-bottom: calc\(var\(--dock-clearance\) \+ env\(safe-area-inset-bottom\)\)/);
  });
});

describe('page primitives', () => {
  it('a left-aligned toolbar keeps filters together and pushes one action to the right', () => {
    expect(rule('.toolbar-start')).toMatch(/justify-content: flex-start/);
    expect(rule('.toolbar-start > .toolbar-push')).toMatch(/margin-left: auto/);
  });

  it('links use a contrast-safe token, not the pastel accent', () => {
    expect(rule('.link-accent')).toMatch(/color: var\(--link\)/);
    expect(css).toMatch(/:root \{[^}]*--link: #[0-9a-f]{6}/i);
  });

  it('the liquid switch stops moving under prefers-reduced-motion', () => {
    const reduced = css.slice(css.lastIndexOf('@media (prefers-reduced-motion: reduce)'));
    expect(reduced).toMatch(/\.toggle-knob[^}]*transition: none/);
  });

  it('the dashboard chart placeholder and the pending KPI trend row reserve their space', () => {
    expect(Number(/min-height: (\d+)px/.exec(rule('.chart-loading'))?.[1])).toBeGreaterThanOrEqual(240);
    expect(Number(/min-height: (\d+)px/.exec(rule('.kpi-trend-pending'))?.[1])).toBeGreaterThanOrEqual(18);
  });

  it('a disabled switch shows a not-allowed cursor as well as dimming', () => {
    expect(rule('.toggle:disabled')).toMatch(/cursor: not-allowed/);
  });
});

/** WCAG relative luminance and contrast ratio of two opaque sRGB colours. */
function luminance([r, g, b]: number[]): number {
  const lin = (c: number) => ((c /= 255) <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}
function contrast(a: number[], b: number[]): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}
const hex = (h: string) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));

/** Token value for a theme: the dark set overrides the light (:root) one. */
function token(theme: 'light' | 'dark', name: string): string {
  const read = (sel: string) => new RegExp(`${sel} \\{[^}]*?${name}: (#[0-9a-f]{6})`, 'i').exec(css)?.[1];
  const value = (theme === 'dark' ? read('prefers-color-scheme: dark\\) \\{\\s*:root') : undefined) ?? read(':root');
  if (!value) throw new Error(`token ${name} missing for ${theme}`);
  return value;
}

describe.each(['light', 'dark'] as const)('token contrast, %s theme (WCAG AA)', (theme) => {
  const t = (n: string) => hex(token(theme, n));
  it.each([
    ['--text', '--bg', 4.5],
    ['--text', '--surface', 4.5],
    ['--text-muted', '--surface', 4.5],
    ['--text-muted', '--surface-2', 4.5],
    ['--text-muted', '--bg', 4.5],
    ['--link', '--surface', 4.5],
    ['--link', '--bg', 4.5],
    ['--link', '--primary-soft', 4.5],
    ['--on-primary', '--primary', 4.5],
    ['--on-primary', '--primary-hover', 4.5],
    ['--on-danger', '--danger', 4.5],
    ['--success', '--success-bg', 4.5],
    ['--warn', '--warn-bg', 4.5],
    ['--danger', '--danger-bg', 4.5],
    ['--danger', '--surface', 4.5],
    ['--input-border', '--surface', 3],
    ['--toggle-off', '--surface', 3],
  ])('%s on %s is at least %s:1', (fg, bg, min) => {
    expect(contrast(t(fg), t(bg))).toBeGreaterThanOrEqual(min);
  });
  it('an Off switch track is 3:1 against the white knob', () => {
    expect(contrast(t('--toggle-off'), [255, 255, 255])).toBeGreaterThanOrEqual(3);
  });
});

describe('quick-action dock on a phone', () => {
  it('keeps every pill inside the glass with a safe inset, instead of the last one running into the edge', () => {
    const phone = phoneBlock('.dock-action');
    // Room for a notch / home indicator on the sides and the bottom.
    expect(phone).toMatch(/\.dock \{[^}]*env\(safe-area-inset-right/);
    expect(phone).toMatch(/\.dock \{[^}]*env\(safe-area-inset-left/);
    expect(phone).toMatch(/\.dock \{[^}]*env\(safe-area-inset-bottom/);
    // Pills may shrink below their text width (4 labels in ~330 px) instead of overflowing the dock.
    expect(phone).toMatch(/\.dock-action \{[^}]*min-width: 0/);
    expect(Number(/\.dock-action \{[^}]*padding: \d+px (\d+)px/.exec(phone)?.[1])).toBeLessThanOrEqual(6);
  });
});

describe('one visible title per page', () => {
  // The top bar no longer repeats the section as visible text (it keeps it for screen readers), so each page's own h1
  // is the visible title. The class name .page-title-sr is historical: it is the list-page h1, now visible.
  const LIST_PAGES = ['audit', 'clients', 'dashboard', 'keys', 'operators', 'outbox', 'products'];

  it('the bar keeps the section title for screen readers only', () => {
    const r = rule('.topbar-title');
    expect(r).toMatch(/position: absolute/);
    expect(r).toMatch(/clip: rect\(0 0 0 0\)/);
    expect(r).not.toMatch(/display: none|visibility: hidden/);
  });

  it('the list-page title is visible text, not clipped', () => {
    expect(rule('.page-title-sr')).not.toMatch(/clip|position: absolute|display: none/);
  });

  it.each(LIST_PAGES)('%s keeps exactly one h1', (page) => {
    const source = readFileSync(resolve(__dirname, `../../app/(dashboard)/${page}/page.tsx`), 'utf8');
    expect(source.match(/<h1\b/g)).toHaveLength(1);
    expect(source).toMatch(/<h1 className="page-title-sr">/);
  });

  it('an action sitting next to the title stays at the end of its row', () => {
    expect(rule('.page-head > .page-title-sr + *')).toMatch(/margin-left: auto/);
  });
});

describe('flat surfaces', () => {
  it('the card is a 1px bordered surface with the card radius', () => {
    const r = rule('.glass');
    expect(r).toMatch(/border: 1px solid var\(--border-strong\)/);
    expect(r).toMatch(/border-radius: var\(--r-card\)/);
    expect(r).toMatch(/background: var\(--surface\)/);
  });

  it('buttons and fields use the 12px control radius', () => {
    expect(css).toMatch(/--r: 12px/);
    expect(rule('.glass-input')).toMatch(/border-radius: var\(--r\)/);
  });
});

describe('dock labels', () => {
  it('truncate with an ellipsis rather than spilling out of their pill', () => {
    const r = rule('.dock-action');
    expect(r).toMatch(/overflow: hidden/);
    expect(r).toMatch(/text-overflow: ellipsis/);
    expect(r).toMatch(/white-space: nowrap/);
  });
});

describe('legacy stylesheet', () => {
  it.each(['.mesh-bg', '.glass-panel', '.admin-card', '.admin-heading', '.btn-primary'])('no longer defines the unused %s', (cls) => {
    const escaped = cls.replace('.', '\\.');
    expect(css).not.toMatch(new RegExp(`${escaped}[\\s,{:]`));
  });

  it('declares the palette error and the button layout once each', () => {
    expect(css.match(/\n {2}\.palette-error \{/g) ?? []).toHaveLength(1);
    // The inline-flex button layout lives in the one shared button rule, not in a second block further down.
    expect(rule('.btn-glass,\n  .btn-glass-primary,\n  .btn-glass-danger')).toMatch(/display: inline-flex/);
  });

  it('switches the liquid knob off for reduced motion in one place', () => {
    const start = css.lastIndexOf('@media (prefers-reduced-motion: reduce)');
    const reduced = css.slice(start, css.indexOf('\n}\n', start));
    expect(reduced.match(/\.toggle-knob/g) ?? []).toHaveLength(1);
  });
});

describe('safe-area insets on the desktop shell', () => {
  it('pads the bar and the content with env(safe-area-inset-*), so a landscape phone wider than 900px clears the notch', () => {
    expect(rule('.appbar')).toContain('env(safe-area-inset-top)');
    for (const r of [rule('.topbar'), rule('.shell-content')]) {
      expect(r).toContain('env(safe-area-inset-right)');
      expect(r).toContain('env(safe-area-inset-left)');
    }
  });
});

describe('back to top', () => {
  it('is fixed bottom right with safe-area margins and a visible focus ring', () => {
    const r = rule('.back-to-top');
    expect(r).toMatch(/position: fixed/);
    expect(r).toContain('env(safe-area-inset-right)');
    expect(r).toContain('env(safe-area-inset-bottom)');
    expect(rule('.back-to-top:focus-visible')).toMatch(/outline: 3px solid var\(--link\)/);
  });
});
