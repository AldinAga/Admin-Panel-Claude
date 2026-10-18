import { describe, expect, it } from 'vitest';
import { viewport } from '@/app/layout';

/**
 * The dock and the shell use env(safe-area-inset-*). Those resolve to 0 unless the page opts into the whole screen
 * with viewport-fit=cover, so without it the insets are dead code on a notched phone. On a desktop browser the
 * values are 0 either way and max(12px, env(...)) keeps the 12 px margin.
 */
describe('root layout viewport', () => {
  it('extends under the notch (viewport-fit=cover) so the safe-area insets take effect', () => {
    expect(viewport.viewportFit).toBe('cover');
  });

  it('keeps a normal responsive viewport', () => {
    expect(viewport.width ?? 'device-width').toBe('device-width');
    expect(viewport.initialScale ?? 1).toBe(1);
  });
});
