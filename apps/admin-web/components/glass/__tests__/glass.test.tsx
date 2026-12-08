import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fireEvent, render, screen } from '@testing-library/react';
import { GlassCard } from '@/components/glass/GlassCard';
import { GlassBackdrop } from '@/components/glass/GlassBackdrop';
import { SpringPress } from '@/components/glass/SpringPress';
import config from '../../../tailwind.config';

const css = readFileSync(resolve(__dirname, '../../../app/globals.css'), 'utf8');

/** The body of the first `@media (...)` block whose query contains `query`. */
function mediaBlock(query: string): string {
  const start = css.indexOf(`@media (${query})`);
  if (start < 0) return '';
  let depth = 0;
  for (let i = css.indexOf('{', start); i < css.length; i++) {
    if (css[i] === '{') depth++;
    if (css[i] === '}' && --depth === 0) return css.slice(css.indexOf('{', start) + 1, i);
  }
  return '';
}

describe('GlassCard', () => {
  it('carries the glass class and merges the caller classes', () => {
    render(
      <GlassCard className="p-4" data-testid="c">
        x
      </GlassCard>
    );
    const el = screen.getByTestId('c');
    expect(el).toHaveClass('glass');
    expect(el).toHaveClass('p-4');
    expect(el).not.toHaveClass('glass-interactive');
  });

  it('renders as the requested element', () => {
    render(
      <GlassCard as="section" data-testid="c">
        x
      </GlassCard>
    );
    expect(screen.getByTestId('c').tagName).toBe('SECTION');
  });

  it('interactive cards track the pointer for the glare', () => {
    render(
      <GlassCard interactive data-testid="c">
        x
      </GlassCard>
    );
    const el = screen.getByTestId('c');
    expect(el).toHaveClass('glass-interactive');
    el.getBoundingClientRect = () => ({ left: 10, top: 20, width: 100, height: 100 }) as DOMRect;
    // jsdom has no PointerEvent (clientX would be dropped), so dispatch a MouseEvent carrying the pointer type name.
    fireEvent(el, new MouseEvent('pointermove', { clientX: 60, clientY: 50, bubbles: true }));
    expect(el.style.getPropertyValue('--mx')).toBe('50px');
    expect(el.style.getPropertyValue('--my')).toBe('30px');
  });

  it('non-interactive cards do not track the pointer', () => {
    render(<GlassCard data-testid="c">x</GlassCard>);
    const el = screen.getByTestId('c');
    fireEvent.pointerMove(el, { clientX: 60, clientY: 50 });
    expect(el.style.getPropertyValue('--mx')).toBe('');
  });
});

describe('GlassBackdrop / SpringPress', () => {
  it('backdrop component (no longer mounted by the shell) is decorative: hidden from assistive tech, three blobs', () => {
    const { container } = render(<GlassBackdrop />);
    const el = container.firstElementChild as HTMLElement;
    expect(el).toHaveAttribute('aria-hidden', 'true');
    expect(el.querySelectorAll('.glass-blob')).toHaveLength(3);
  });

  it('SpringPress wraps its child behavior with the spring class', () => {
    render(
      <SpringPress as="button" type="button">
        go
      </SpringPress>
    );
    expect(screen.getByRole('button', { name: 'go' })).toHaveClass('spring-press');
  });
});

describe('globals.css contract', () => {
  it('defines the cobalt tokens for light (:root) and dark (html.dark)', () => {
    for (const t of [
      'bg',
      'surface',
      'surface-2',
      'border',
      'border-strong',
      'input-border',
      'text',
      'text-muted',
      'primary',
      'primary-hover',
      'on-primary',
      'primary-soft',
      'link',
      'success',
      'warn',
      'danger',
      'danger-bg',
      'scrim',
      'r',
      'r-card',
    ]) {
      expect(css).toContain(`--${t}:`);
    }
    expect(css).toMatch(/html\.dark\s*\{/);
    expect(css).toContain('--primary: #4456c5');
    expect(css).toMatch(/:root \{[^}]*--link: #3446b4/);
    expect(css).toMatch(/html\.dark \{[^}]*--link: #aec2fe/);
  });

  it('the legacy token names resolve to the new tokens', () => {
    expect(css).toContain('--glass: var(--surface)');
    expect(css).toContain('--accent: var(--link)');
    expect(css).toContain('--bg-1: var(--bg)');
  });

  it('has no glass effects left: no blur, gradient, glow or spring curve', () => {
    const code = css.replace(/\/\*[\s\S]*?\*\//g, '');
    expect(code).not.toMatch(/backdrop-filter\s*:\s*blur|linear-gradient|radial-gradient|conic-gradient|mix-blend-mode|filter:\s*blur/);
    expect(code).not.toContain('cubic-bezier(0.34, 1.56');
    expect(code).not.toMatch(/box-shadow:[^;]*rgba?\(/);
  });

  it('stops page and press motion under prefers-reduced-motion', () => {
    const block = mediaBlock('prefers-reduced-motion: reduce');
    expect(block).toMatch(/\.spring-press:active[^}]*transform:\s*none/);
    expect(block).toMatch(/\.back-to-top[^}]*animation:\s*none/);
  });

  it('keeps cards legible in forced-colors (high contrast) mode', () => {
    const block = mediaBlock('forced-colors: active');
    expect(block).toMatch(/\.glass[^{]*\{[^}]*border:[^;]*CanvasText/);
  });
});

describe('tailwind config', () => {
  const colors = (config.theme?.extend?.colors ?? {}) as Record<string, unknown>;

  it('defines the colours the older components referenced but never had', () => {
    expect(colors.background).toBeDefined();
    expect(colors.muted).toBeDefined();
    expect(colors.primary).toBeDefined();
  });

  it('keeps the primary numeric scale and adds a variable-backed default', () => {
    const primary = colors.primary as Record<string | number, string>;
    expect(primary[500]).toBe('#4456c5');
    expect(primary.DEFAULT).toBe('var(--accent)');
  });
});
