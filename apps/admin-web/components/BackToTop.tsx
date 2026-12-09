'use client';

import { useEffect, useState } from 'react';
import { ArrowUp } from 'lucide-react';

/**
 * Floating "Nazad na vrh" button (owner standard: every page has one). The document scrolls, not .shell-content, so
 * the scroll position is window.scrollY. It appears after the first screen and, on click, scrolls up and hands focus to
 * <main> so a keyboard user continues from the top instead of from a link far below. The page must have scrolled more than
 * 120 px (or one screen on a shorter window), so it does not clutter a page that fits on the screen.
 *
 * @param inert True while the phone drawer is open: like the dock, the button sits outside the inert .shell-main.
 */
export default function BackToTop({ inert = false }: { inert?: boolean }) {
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    // 120 px of scroll, so a page only slightly taller than the screen gets the button too; on a window shorter than that, one screen.
    const sync = () => setVisible(window.scrollY > Math.min(window.innerHeight, 120));
    sync();
    window.addEventListener('scroll', sync, { passive: true });
    return () => window.removeEventListener('scroll', sync);
  }, []);

  if (!visible) return null;

  function goTop() {
    const reduced = typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    window.scrollTo({ top: 0, behavior: reduced ? 'auto' : 'smooth' });
    const main = document.getElementById('main-content') ?? document.querySelector<HTMLElement>('main');
    if (main) {
      main.tabIndex = -1;
      main.focus({ preventScroll: true });
    }
  }

  return (
    <button
      type="button"
      className="back-to-top"
      aria-label="Nazad na vrh"
      onClick={goTop}
      inert={inert}
      aria-hidden={inert || undefined}
    >
      <ArrowUp size={20} aria-hidden="true" />
    </button>
  );
}
