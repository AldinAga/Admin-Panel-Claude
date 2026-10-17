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
