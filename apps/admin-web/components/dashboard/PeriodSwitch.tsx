'use client';

import type { KeyboardEvent } from 'react';

export type Period = 'today' | '7' | '30';

const OPTIONS: { value: Period; label: string }[] = [
  { value: 'today', label: 'Danas' },
  { value: '7', label: '7 dana' },
  { value: '30', label: '30 dana' },
];

/**
 * Danas / 7 dana / 30 dana in the sliding glass pill. Same pattern as the theme switch: fixed-width cells so the
 * pill is placed by index with a CSS transform (the spring is in `.seg-pill`, and is switched off for reduced motion).
 */
export function PeriodSwitch({ value, onChange }: { value: Period; onChange: (p: Period) => void }) {
  const index = OPTIONS.findIndex((o) => o.value === value);

  function onKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    const step = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 0;
    if (!step) return;
    e.preventDefault();
    const next = OPTIONS[(index + step + OPTIONS.length) % OPTIONS.length];
    onChange(next.value);
    e.currentTarget.querySelector<HTMLButtonElement>(`[data-period="${next.value}"]`)?.focus();
  }

  return (
    <div role="radiogroup" aria-label="Period" className="seg seg-period" onKeyDown={onKeyDown}>
      <span className="seg-pill" aria-hidden="true" style={{ transform: `translateX(${index * 100}%)` }} />
      {OPTIONS.map((o) => (
        <button
          key={o.value}
          type="button"
          role="radio"
          aria-checked={o.value === value}
          data-period={o.value}
          tabIndex={o.value === value ? 0 : -1}
          className={o.value === value ? 'on' : undefined}
          onClick={() => onChange(o.value)}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}
