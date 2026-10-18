'use client';

import { useEffect, useState, type KeyboardEvent, type ReactNode } from 'react';
import { useThemeMode } from '@/components/ThemeProvider';
import type { ThemeMode } from '@/lib/theme';

const svg = {
  width: 16,
  height: 16,
  viewBox: '0 0 24 24',
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 2,
  strokeLinecap: 'round' as const,
  strokeLinejoin: 'round' as const,
  'aria-hidden': true,
};

// Icons and labels are the approved prototype's: monitor follows the system, sun is light, moon is dark.
const OPTIONS: { mode: ThemeMode; label: string; icon: ReactNode }[] = [
  {
    mode: 'system',
    label: 'Prati sistem',
    icon: (
      <svg {...svg}>
        <rect x="3" y="4" width="18" height="12" rx="2" />
        <path d="M8 20h8M12 16v4" />
      </svg>
    ),
  },
  {
    mode: 'light',
    label: 'Svetla tema',
    icon: (
      <svg {...svg}>
        <circle cx="12" cy="12" r="4" />
        <path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" />
      </svg>
    ),
  },
  {
    mode: 'dark',
    label: 'Tamna tema',
    icon: (
      <svg {...svg}>
        <path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z" />
      </svg>
    ),
  },
];

/**
 * Icon-only three-way theme choice in a sliding glass pill. The buttons have a
 * fixed width, so the pill is positioned by index (a CSS transform) instead of
 * by measuring the DOM, which keeps it correct before fonts/layout settle and in
 * environments without layout.
 */
export function ThemeModeSwitch() {
  const { mode, setMode, ready } = useThemeMode();
  const index = OPTIONS.findIndex((o) => o.mode === mode);

  // The provider reads the stored mode after mount, so the pill is first drawn at 'system' and then corrected to the
  // stored mode. Animating that correction shows the pill sliding across on every page load. The transition is
  // therefore off (and identical on the server and in the first client render, so hydration agrees) until the render
  // that carries the stored mode has been committed; only then does an effect switch animation on for user picks.
  const [animate, setAnimate] = useState(false);
  useEffect(() => {
    if (ready) setAnimate(true);
  }, [ready]);

  // A radiogroup is one tab stop; arrows move the selection like native radios.
  function onKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    const step = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 0;
    if (!step) return;
    e.preventDefault();
    const next = OPTIONS[(index + step + OPTIONS.length) % OPTIONS.length];
    setMode(next.mode);
    e.currentTarget.querySelector<HTMLButtonElement>(`[data-mode="${next.mode}"]`)?.focus();
  }

  return (
    <div role="radiogroup" aria-label="Tema" className="seg seg-icons" onKeyDown={onKeyDown}>
      <span
        className="seg-pill"
        aria-hidden="true"
        style={{ transform: `translateX(${index * 100}%)`, transition: animate ? undefined : 'none' }}
      />
      {OPTIONS.map((o) => (
        <button
          key={o.mode}
          type="button"
          role="radio"
          aria-checked={o.mode === mode}
          aria-label={o.label}
          title={o.label}
          data-mode={o.mode}
          tabIndex={o.mode === mode ? 0 : -1}
          className={o.mode === mode ? 'on' : undefined}
          onClick={() => setMode(o.mode)}
        >
          {o.icon}
        </button>
      ))}
    </div>
  );
}
