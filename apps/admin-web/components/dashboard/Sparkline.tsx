import { memo } from 'react';

/**
 * Tiny trend line for a KPI card. Decorative (the trend text next to it carries the meaning), so it is hidden
 * from assistive technology. It draws nothing when the series says nothing: fewer than two points, or all zero
 * (a brand-new system) — a flat line at the bottom would read as "measured, and nothing happened".
 *
 * Memoised on the series' contents: the KPI cards re-render on every frame of their count-up, and the page hands
 * each sparkline a freshly sliced array, so a plain reference check would never skip the redraw.
 */
function SparklineImpl({ values, color = 'var(--accent)' }: { values: number[]; color?: string }) {
  if (values.length < 2 || values.every((v) => v === 0)) return null;

  const W = 110;
  const H = 40;
  const PAD = 3; // keeps the round caps inside the viewBox
  const min = Math.min(...values);
  const max = Math.max(...values);
  // A flat non-zero series has no range to scale by; centre it instead of dividing by zero.
  const y = (v: number) => (max === min ? H / 2 : H - PAD - ((v - min) / (max - min)) * (H - 2 * PAD));
  const points = values.map((v, i) => `${((i / (values.length - 1)) * W).toFixed(1)},${y(v).toFixed(1)}`).join(' ');

  return (
    <svg className="spark" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" aria-hidden="true" focusable="false">
      <polyline
        points={points}
        fill="none"
        stroke={color}
        strokeWidth="2.4"
        strokeLinecap="round"
        strokeLinejoin="round"
        vectorEffect="non-scaling-stroke"
      />
    </svg>
  );
}

export const Sparkline = memo(
  SparklineImpl,
  (a, b) => a.color === b.color && a.values.length === b.values.length && a.values.every((v, i) => v === b.values[i])
);
