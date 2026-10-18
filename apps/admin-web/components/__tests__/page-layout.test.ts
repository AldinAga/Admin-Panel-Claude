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
/** The text of the `@media (max-width: 900px)` block that declares `marker`. */
function phoneBlock(marker: string): string {
  let at = css.indexOf('@media (max-width: 900px) {');
  while (at >= 0) {
    const end = css.indexOf('\n}\n', at);
    const body = css.slice(at, end);
    if (body.includes(marker)) return body;
    at = css.indexOf('@media (max-width: 900px) {', at + 1);
  }
  return '';
}

describe('phone layout (375 px)', () => {
  it('collapses the sidebar into an off-canvas, hidden drawer and the grid to one column', () => {
    const phone = phoneBlock('.shell-side');
    expect(phone).toMatch(/\.shell \{[^}]*grid-template-columns: minmax\(0, 1fr\)/);
    expect(phone).toMatch(/\.shell-side \{[^}]*position: fixed/);
    expect(phone).toMatch(/\.shell-side \{[^}]*visibility: hidden/);
    expect(phone).toMatch(/\.shell-side \{[^}]*translateX\(calc\(-100%/);
  });

  it('lets a table scroll inside its own card instead of widening the page', () => {
    expect(rule('.data-scroll')).toMatch(/overflow-x: auto/);
    // A floor on the table width is what turns "squeezed and wrapped" into "scrolls".
    expect(rule('.data-table')).toMatch(/min-width: \d+px/);
    expect(rule('.table-card')).toMatch(/min-width: 0/);
    expect(rule('.page > *')).toMatch(/min-width: 0/);
  });

  it('keeps room under the content for the floating dock, at desktop and on the phone', () => {
    const desktop = Number(/padding-bottom: (\d+)px/.exec(rule('.shell-content'))?.[1]);
    expect(desktop).toBeGreaterThanOrEqual(100);
    const phone = Number(/\.shell-content \{[^}]*padding-bottom: (\d+)px/.exec(phoneBlock('.shell-content'))?.[1]);
    // The phone dock is full width; the padding may not shrink below the desktop one.
    expect(phone).toBeGreaterThanOrEqual(desktop);
  });
});

describe('page primitives', () => {
  it('links use a contrast-safe token, not the pastel accent', () => {
    expect(rule('.link-accent')).toMatch(/color: var\(--link\)/);
    expect(css).toMatch(/html:not\(\.dark\) \{[^}]*--link: #[0-9a-f]{6}/i);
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

describe('liquid switch contrast (WCAG 1.4.11, 3:1 for a control boundary)', () => {
  // The light theme's pale glass made the off track (a 24% wash of the text colour) about 1.5:1 against both the
  // knob and the surface, so an Off switch was nearly invisible. The light theme therefore carries its own,
  // stronger wash. Dark was fine and keeps the base rule.
  const lightToken = (name: string) => new RegExp(`html:not\\(\\.dark\\) \\{[^}]*${name}: (#[0-9a-f]{6})`, 'i').exec(css)?.[1] ?? '';
  const lightTrack =
    /html:not\(\.dark\) \.toggle:not\(\.on\) \{[^}]*background: color-mix\(in srgb, var\(--text\) (\d+)%, transparent\)/.exec(css);

  it('has a light-theme off track rule', () => {
    expect(lightTrack, 'no `html:not(.dark) .toggle` rule with a --text colour-mix background').not.toBeNull();
  });

  it('an Off switch in the light theme reaches 3:1 against both the white knob and the pale surface', () => {
    const wash = Number(lightTrack?.[1] ?? 0) / 100;
    const text = hex(lightToken('--text'));
    // The lightest plausible surface behind a card is the page background itself; the glass only lightens it.
    const surface = hex(lightToken('--bg-1'));
    const track = text.map((c, i) => c * wash + surface[i] * (1 - wash));
    expect(contrast(track, [255, 255, 255]), 'track vs knob').toBeGreaterThanOrEqual(3);
    expect(contrast(track, surface), 'track vs surface').toBeGreaterThanOrEqual(3);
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
  // The top bar already names the section; a list page repeating it as a visible h1 said the same word twice in
  // a row. The h1 stays in the outline (the page's one accessible heading) but is visually hidden on those pages.
  const LIST_PAGES = ['audit', 'clients', 'dashboard', 'keys', 'operators', 'outbox', 'products'];

  it('the visually hidden title class clips instead of using display:none, so the heading stays accessible', () => {
    const r = rule('.page-title-sr');
    expect(r).toMatch(/position: absolute/);
    expect(r).toMatch(/width: 1px/);
    expect(r).toMatch(/clip: rect\(0, 0, 0, 0\)/);
    expect(r).not.toMatch(/display: none|visibility: hidden/);
  });

  it.each(LIST_PAGES)('%s keeps exactly one h1, hidden visually because the top bar shows the same title', (page) => {
    const source = readFileSync(resolve(__dirname, `../../app/(dashboard)/${page}/page.tsx`), 'utf8');
    expect(source.match(/<h1\b/g)).toHaveLength(1);
    expect(source).toMatch(/<h1 className="page-title-sr">/);
  });

  it('an action sitting next to a hidden title stays at the end of its row', () => {
    expect(rule('.page-head > .page-title-sr + *')).toMatch(/margin-left: auto/);
  });
});

describe('cost of the glass on small or low-power screens', () => {
  it('stops the drifting blobs on touch, phone width and reduced transparency (about a dozen backdrop-filter layers sit on them)', () => {
    const at = css.indexOf('@media (hover: none), (max-width: 900px), (prefers-reduced-transparency: reduce) {');
    expect(at, 'no media block for touch / phone / reduced transparency').toBeGreaterThanOrEqual(0);
    const block = css.slice(at, css.indexOf('\n}\n', at));
    expect(block).toMatch(/\.glass-blob \{[^}]*animation: none/);
    // It has to come after the rule that starts the animation, or the later declaration would not win.
    expect(at).toBeGreaterThan(css.indexOf('animation: glass-drift'));
  });

  it('still lets the blobs drift for a mouse on a desktop screen', () => {
    expect(rule('.glass-blob')).toMatch(/animation: glass-drift/);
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
    expect(css.match(/display: inline-flex;[^}]*text-decoration: none/g) ?? []).toHaveLength(1);
    expect(rule('.btn-glass,\n  .btn-glass-primary,\n  .btn-glass-danger')).toMatch(/display: inline-flex/);
  });

  it('switches the liquid knob off for reduced motion in one place', () => {
    const start = css.lastIndexOf('@media (prefers-reduced-motion: reduce)');
    const reduced = css.slice(start, css.indexOf('\n}\n', start));
    expect(reduced.match(/\.toggle-knob/g) ?? []).toHaveLength(1);
  });
});

describe('safe-area insets on the desktop shell', () => {
  it('pads every side with max(22px, env(safe-area-inset-*)), so a landscape phone wider than 900px clears the notch', () => {
    const shell = /\n {2}\.shell \{[^}]*\}/.exec(css)?.[0] ?? '';
    expect(shell).toContain('grid-template-columns: 250px');
    for (const side of ['top', 'right', 'bottom', 'left']) {
      expect(shell).toContain(`max(22px, env(safe-area-inset-${side}))`);
    }
  });
});
