import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * The redesign's Tailwind colours (background, foreground, muted, glass, ok, warn, danger, primary DEFAULT) are plain
 * `var(--token)` strings, which Tailwind cannot inject an alpha channel into: `bg-primary/20` generates NO CSS and the
 * element silently renders transparent. We chose to keep the tokens as plain var() strings (the prototype's tokens
 * already carry their own alpha) and forbid the modifier instead of converting every token to the
 * `rgb(var(--x) / <alpha-value>)` form. The numbered primary scale (primary-600/55) is real hex and is not affected.
 */
const ROOTS = ['app', 'components'].map((d) => resolve(__dirname, '../..', d));
const FORBIDDEN =
  /\b(?:bg|text|border|ring|outline|from|to|via|fill|stroke|shadow|divide|placeholder|caret|accent|decoration)-(?:background|foreground|muted|glass|glass-strong|ok|warn|danger|primary)\/[\d[]/;

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    if (name === 'node_modules' || name === '__tests__' || name === '.next') return [];
    if (statSync(full).isDirectory()) return sources(full);
    return /\.(tsx?|css)$/.test(name) ? [full] : [];
  });
}

const css = readFileSync(resolve(__dirname, '../../app/globals.css'), 'utf8');
/** The declaration block of the first rule whose selector text is exactly `selector`. */
const block = (selector: string) => {
  const start = css.indexOf(`${selector} {`);
  return start < 0 ? '' : css.slice(start, css.indexOf('}', start));
};

describe('stylesheet accessibility rules', () => {
  it('placeholders use the readable --text-soft, not the faint --muted', () => {
    expect(block('.glass-input::placeholder')).toContain('var(--text-soft)');
    expect(block('.glass-input::placeholder')).not.toContain('--muted');
  });

  // The overlap bug: `.glass-input`'s padding shorthand comes later in the file, so a single-class rule loses to it
  // and the typed text runs under the field icon.
  it('login inputs keep room for their icon (two classes beat the later .glass-input padding)', () => {
    expect(block('.glass-input.login-input')).toContain('padding-left: 2.75rem');
  });

  // The KPI overlap: an absolutely positioned sparkline sat on top of the trend text and link.
  it('the KPI sparkline stays in the flow, under the figures', () => {
    expect(block('.spark')).not.toContain('position: absolute');
  });

  it('forced-colors gives nav links and dock actions a visible border', () => {
    const forced = css.slice(css.indexOf('@media (forced-colors: active) {'));
    expect(forced).toMatch(/\.nav-link,\s*\.dock-action \{\s*border: 1px solid ButtonText;/);
  });
});

describe('token colours', () => {
  it('are never used with an opacity modifier', () => {
    const offenders = ROOTS.flatMap(sources).filter((f) => FORBIDDEN.test(readFileSync(f, 'utf8')));
    expect(offenders).toEqual([]);
  });

  it('the pattern really does catch the mistake (positive control)', () => {
    expect(FORBIDDEN.test('className="bg-primary/20"')).toBe(true);
    expect(FORBIDDEN.test('className="text-danger/80"')).toBe(true);
    expect(FORBIDDEN.test('className="bg-primary-600/55 bg-white/60"')).toBe(false);
  });
});
